"""Fit the experimental Showdown observation model using PyTorch."""
import argparse
from contextlib import nullcontext
import hashlib
import json
import sys
from pathlib import Path
import tempfile
from time import perf_counter

import torch
from torch import nn
from torch.nn import functional as F
from torch.utils.data import DataLoader


SCHEMA = "reg-md-relational/1"
MODEL = "factorized-attention/1"
BUCKETS, FIELDS, SCALARS = 32768, 8, 18


class AttentionBlock(nn.Module):
    def __init__(self, width):
        super().__init__()
        self.norm = nn.LayerNorm(width)
        self.qkv = nn.Linear(width, width * 3)
        self.out = nn.Linear(width, width)
        self.ff = nn.Sequential(nn.LayerNorm(width), nn.Linear(width, width * 2),
                                nn.GELU(), nn.Linear(width * 2, width))

    def forward(self, x, mask):
        batch, length, width = x.shape
        # Explicit operations also work with backends that lack fused SDPA.
        q, k, v = self.qkv(self.norm(x)).chunk(3, dim=-1)
        def heads(tensor):
            return tensor.reshape(batch, length, 4, width // 4).transpose(1, 2)
        q, k, v = map(heads, (q, k, v))
        scores = q @ k.transpose(-1, -2) * ((width // 4) ** -0.5)
        attention = scores.masked_fill(~mask[:, None, None, :], -10000).softmax(dim=-1)
        attended = (attention @ v).transpose(1, 2).reshape(batch, length, width)
        x = x + self.out(attended)
        return x + self.ff(x)


class EliteNet(nn.Module):
    def __init__(self, width, layers):
        super().__init__()
        self.categories_low = nn.Embedding(128, width, padding_idx=0)
        self.categories_high = nn.Embedding(256, width, padding_idx=0)
        self.field_multipliers = nn.Parameter(torch.ones(FIELDS, width))
        self.numbers = nn.Linear(SCALARS, width)
        self.encoder = nn.ModuleList(AttentionBlock(width) for _ in range(layers))
        self.value = nn.Sequential(nn.LayerNorm(width), nn.Linear(width, 1))
        self.policy = nn.Sequential(nn.LayerNorm(width), nn.Linear(width, width), nn.GELU(),
                                    nn.Linear(width, 1))
        self.context = nn.Linear(width, width)

    def embed(self, cats, nums):
        low = self.categories_low(cats[..., 0])
        high = self.categories_high(cats[..., 1])
        return ((low + high) * self.field_multipliers).sum(dim=-2) + self.numbers(nums)

    def forward(self, state_cat, state_num, state_mask, action_cat, action_num, action_mask):
        state = self.embed(state_cat, state_num)
        for block in self.encoder:
            state = block(state, state_mask)
        context = state[:, 0]
        actions = self.embed(action_cat, action_num)
        logits = self.policy(actions + self.context(context)[:, None, :]).squeeze(-1)
        return self.value(context).squeeze(-1), logits.masked_fill(~action_mask, -10000)


def encode_row(row):
    def tensors(name):
        cats = torch.tensor([token["cat"] for token in row[name]], dtype=torch.long)
        nums = torch.tensor([token["num"] for token in row[name]], dtype=torch.float32)
        if cats.ndim != 2 or cats.size(1) != FIELDS or nums.shape != (cats.size(0), SCALARS):
            raise ValueError(f"Bad {name} token shape")
        return torch.stack((cats % 128, cats // 128), dim=-1), nums
    return (*tensors("state"), *tensors("actions"))



def load_rows(path):
    with path.open(encoding="utf-8-sig") as file:
        metadata = json.loads(next(file))
        if (metadata.get("schema"), metadata.get("buckets"), metadata.get("tokenFields"),
                metadata.get("scalars")) != (SCHEMA, BUCKETS, FIELDS, SCALARS):
            raise ValueError(f"{path}: incompatible observation schema")
        groups = {}
        splits = {"train": [], "validation": []}
        for line in file:
            row = json.loads(line)
            split = row["split"]
            if groups.setdefault(row["pair"], split) != split:
                raise ValueError(f"{path}: match pair leaked across splits")
            if not row["state"] or not 0 <= row["selected"] < len(row["actions"]) or row["y"] not in (0, 0.5, 1):
                raise ValueError(f"{path}: invalid value or policy target")
            splits[split].append((*encode_row(row), row["y"], row["selected"]))
    if not all(splits.values()):
        raise ValueError("Both training and validation need complete matches")
    return metadata, splits


def collate(rows):
    def padded(columns):
        cats, nums = columns
        cat = nn.utils.rnn.pad_sequence(cats, batch_first=True)
        num = nn.utils.rnn.pad_sequence(nums, batch_first=True)
        return cat, num, cat[:, :, 0].ne(0).any(dim=-1)
    state_cat, state_num, action_cat, action_num, labels, selected = zip(*rows)
    return (*padded((state_cat, state_num)), *padded((action_cat, action_num)),
            torch.tensor(labels, dtype=torch.float32), torch.tensor(selected, dtype=torch.long))


def select_device(requested):
    if requested == "cpu":
        return torch.device("cpu"), "CPU"
    if requested in ("auto", "cuda") and torch.cuda.is_available():
        return torch.device("cuda"), torch.cuda.get_device_name()
    if requested in ("auto", "directml"):
        try:
            import torch_directml
            if torch_directml.device_count():
                return torch_directml.device(), torch_directml.device_name(torch_directml.default_device()).rstrip("\0")
        except ImportError:
            if requested == "directml":
                raise RuntimeError("Install torch-directml in this Python environment") from None
    if requested != "auto":
        raise RuntimeError(f"No {requested} device available")
    return torch.device("cpu"), "CPU"


class DirectMLAdamW(torch.optim.Optimizer):
    """AdamW with primitive tensor operations supported by DirectML."""
    def __init__(self, parameters, lr):
        super().__init__(parameters, {"lr": lr, "betas": (0.9, 0.999), "eps": 1e-8, "weight_decay": 0.01})

    @torch.no_grad()
    def step(self):
        for group in self.param_groups:
            beta1, beta2 = group["betas"]
            rate = group["lr"]
            for param in group["params"]:
                grad = param.grad
                if grad is None:
                    continue
                state = self.state[param]
                if not state:
                    state["step"] = torch.zeros(())
                    state["exp_avg"] = torch.zeros_like(param)
                    state["exp_avg_sq"] = torch.zeros_like(param)
                state["step"].add_(1)
                step = int(state["step"].item())
                mean, sq_mean = state["exp_avg"], state["exp_avg_sq"]
                mean.mul_(beta1).add_(grad, alpha=1 - beta1)
                sq_mean.mul_(beta2).add_(grad.square(), alpha=1 - beta2)
                denom = sq_mean.sqrt().div_(max(1e-12, 1 - beta2 ** step) ** 0.5).add_(group["eps"])
                param.mul_(1 - rate * group["weight_decay"])
                param.add_(mean / denom, alpha=-rate / (1 - beta1 ** step))


def cpu_payload(value):
    if isinstance(value, torch.Tensor):
        return value.detach().cpu()
    if isinstance(value, dict):
        return {key: cpu_payload(item) for key, item in value.items()}
    if isinstance(value, list):
        return [cpu_payload(item) for item in value]
    return value



def save_checkpoint(path, payload):
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as file:
        temp = Path(file.name)
    try:
        torch.save(cpu_payload(payload), temp)
        temp.replace(path)
    finally:
        temp.unlink(missing_ok=True)


def epoch_pass(model, loader, device, optimizer=None, amp=False, reinforce=False):
    training = optimizer is not None
    model.train(training)
    totals = torch.zeros(4, device=device)
    count = 0
    started = perf_counter()
    for data in loader:
        *inputs, y, selected = (tensor.to(device, non_blocking=device.type == "cuda") for tensor in data)
        if training:
            optimizer.zero_grad(set_to_none=True)
        with torch.set_grad_enabled(training):
            with torch.autocast(device_type="cuda", dtype=torch.bfloat16) if amp else nullcontext():
                value, policy = model(*inputs)
            # Float32 losses keep extreme probabilities and masks stable.
            value, policy = value.float(), policy.float()
            if device.type == "privateuseone":
                # DirectML 2.4.1 falls back on log_sigmoid; keep this equivalent softplus on-device.
                value_loss = (torch.logsumexp(torch.stack((torch.zeros_like(value), value)), dim=0) - y * value).mean()
            else:
                value_loss = F.binary_cross_entropy_with_logits(value, y)
            if reinforce:
                weights = 0.2 + 0.8 * y
                policy_loss = (weights * F.cross_entropy(policy, selected, reduction="none")).mean()
            else:
                policy_loss = F.cross_entropy(policy, selected)
            loss = value_loss + 0.25 * policy_loss
            if training:
                loss.backward()
                nn.utils.clip_grad_norm_(model.parameters(), 1.0, foreach=False)
                optimizer.step()
        with torch.no_grad():
            totals += torch.stack((value_loss * len(y), policy_loss * len(y),
                                  (value.sigmoid() - y).square().sum(), (policy.argmax(1) == selected).float().sum()))
        count += len(y)
    result = (totals / count).tolist()  # Synchronizes the device once per partition.
    seconds = perf_counter() - started
    if not all(abs(value) < float("inf") for value in result):
        raise RuntimeError("Training produced a non-finite metric")
    return dict(zip(("logLoss", "policyLoss", "brier", "policyAccuracy"), result),
                positions=count, seconds=seconds, positionsPerSecond=count / seconds)


def train(args):
    device, name = select_device(args.device)
    use_cuda = device.type == "cuda"
    amp = use_cuda and torch.cuda.is_bf16_supported() and not args.fp32
    torch.set_num_threads(args.cpu_threads)
    torch.manual_seed(args.seed)
    if use_cuda and not args.fp32:
        torch.set_float32_matmul_precision("high")
    with args.data.open("rb") as file:
        digest = hashlib.file_digest(file, "sha256").hexdigest()
    metadata, rows = load_rows(args.data)
    config = {"width": args.width, "layers": args.layers}
    hparams = {"batch": args.batch, "lr": args.lr, "seed": args.seed}
    model = EliteNet(**config).to(device)
    optimizer = (DirectMLAdamW(model.parameters(), args.lr) if device.type == "privateuseone"
                 else torch.optim.AdamW(model.parameters(), lr=args.lr, fused=use_cuda, foreach=False))
    first = 0
    if args.initialize:
        initial = torch.load(args.initialize, map_location="cpu", weights_only=True)
        if (initial["schema"], initial.get("modelVersion"), initial["modelConfig"]) != (SCHEMA, MODEL, config):
            raise ValueError("Incompatible bootstrap checkpoint")
        model.load_state_dict(initial["model"])
    if args.resume:
        checkpoint = torch.load(args.output, map_location="cpu", weights_only=True)
        if (checkpoint["dataHash"], checkpoint["modelConfig"], checkpoint["hparams"]) != (digest, config, hparams):
            raise ValueError("Checkpoint, dataset or training settings differ")
        if (checkpoint["schema"], checkpoint.get("modelVersion")) != (SCHEMA, MODEL):
            raise ValueError("Incompatible checkpoint model or observation schema")
        model.load_state_dict(checkpoint["model"])
        optimizer.load_state_dict(checkpoint["optimizer"])
        # Backend-specific optimizer choices belong to this process.
        for group in optimizer.param_groups:
            group.update(fused=use_cuda, foreach=False)
        first = checkpoint["epoch"]
    validation = DataLoader(rows["validation"], batch_size=args.batch, collate_fn=collate, pin_memory=use_cuda)
    print(json.dumps({"device": str(device), "name": name, "amp": "bf16" if amp else "fp32",
                      "torch": torch.__version__, "data": metadata, **config, **hparams}), flush=True)
    for epoch in range(first, first + args.epochs):
        shuffle = torch.Generator().manual_seed(args.seed + epoch)
        order = torch.randperm(len(rows["train"]), generator=shuffle).tolist()
        # Keep preview batches separate: their menus can have 360 entries.
        order.sort(key=lambda i: rows["train"][i][2].shape[0] > 128)
        batches = [order[i:i + args.batch] for i in range(0, len(order), args.batch)]
        shuffled_batches = [batches[i] for i in torch.randperm(len(batches), generator=shuffle).tolist()]
        train_loader = DataLoader(rows["train"], batch_sampler=shuffled_batches, collate_fn=collate,
                                  pin_memory=use_cuda)
        result = {"epoch": epoch + 1,
                  "train": epoch_pass(model, train_loader, device, optimizer, amp, metadata.get("selfPlay", False)),
                  "validation": epoch_pass(model, validation, device, amp=amp)}
        save_checkpoint(args.output, {"schema": SCHEMA, "epoch": epoch + 1, "dataHash": digest,
                                     "modelVersion": MODEL, "modelConfig": config, "hparams": hparams, "model": model.state_dict(),
                                     "optimizer": optimizer.state_dict(), "metrics": result})
        print(json.dumps(result), flush=True)


@torch.inference_mode()
def score_stream(args):
    device, name = select_device(args.device)
    torch.set_num_threads(args.cpu_threads)
    checkpoint = torch.load(args.output, map_location="cpu", weights_only=True)
    if (checkpoint["schema"], checkpoint.get("modelVersion")) != (SCHEMA, MODEL):
        raise ValueError("Incompatible checkpoint model or observation schema")
    model = EliteNet(**checkpoint["modelConfig"]).to(device).eval()
    model.load_state_dict(checkpoint["model"])
    print(f"Loaded epoch {checkpoint['epoch']} on {name}", file=sys.stderr, flush=True)
    for line in sys.stdin:
        batch = json.loads(line)
        rows = batch["rows"]
        if batch.get("schema") != SCHEMA or not 1 <= len(rows) <= args.batch:
            raise ValueError("Wrong scoring schema or batch size")
        *inputs, _, _ = collate([(*encode_row(row), 0, 0) for row in rows])
        logits, policy = model(*(tensor.to(device) for tensor in inputs))
        values = logits.sigmoid().tolist()
        policies = policy.tolist()
        print(json.dumps({"id": batch["id"], "rows": [
            {"value": value, "logits": scores[:len(row["actions"])]}
            for row, value, scores in zip(rows, values, policies)
        ]}, allow_nan=False), flush=True)



if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("data", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--device", choices=["auto", "cuda", "directml", "cpu"], default="auto")
    parser.add_argument("--epochs", type=int, default=3, help="Additional epochs when resuming")
    parser.add_argument("--batch", type=int, default=32)
    parser.add_argument("--width", type=int, default=128)
    parser.add_argument("--layers", type=int, default=4)
    parser.add_argument("--seed", type=int, default=83102)
    parser.add_argument("--lr", type=float, default=0.0003)
    parser.add_argument("--cpu-threads", type=int, default=4)
    parser.add_argument("--fp32", action="store_true")
    source = parser.add_mutually_exclusive_group()
    source.add_argument("--resume", action="store_true")
    source.add_argument("--initialize", type=Path, help="Start a new run from saved weights")
    parser.add_argument("--score", action="store_true", help="Score JSONL batches on stdin; use - for data")
    options = parser.parse_args()
    if min(options.epochs, options.batch, options.width, options.layers, options.cpu_threads) < 1 or options.width % 4:
        parser.error("Use positive limits and a width divisible by four")
    if not 0 < options.lr < 1:
        parser.error("Learning rate must be between zero and one")
    if options.score:
        if str(options.data) != "-" or options.resume or options.initialize:
            parser.error("--score expects - and an existing checkpoint")
        score_stream(options)
        sys.exit()
    if options.output.exists() != options.resume:
        parser.error("Provide a new checkpoint path or use --resume with an existing checkpoint")
    train(options)
