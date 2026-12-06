export type PokemonSetProfile = {
  species: string;
  moves: [string, string, string, string];
  evs?: Partial<Record<'hp' | 'atk' | 'def' | 'spa' | 'spd' | 'spe', number>>;
  nature?: string;
  ability?: string;
  item?: string;
  completeness?: 'complete' | 'partial';
  effectiveSpeed?: number;
};

export type SetHypothesis = PokemonSetProfile & {
  id: string;
  weight: number;
  partner?: PokemonSetProfile;
};

export type Evidence =
  | { kind: 'move-revealed'; species: string; move: string; method: 'own' | 'copied-or-unknown' }
  | { kind: 'ability-activated'; species: string; ability: string }
  | { kind: 'ability-did-not-activate'; species: string; ability: string; context: 'weather-was-clear' | 'weather-already-active'; suppressed?: boolean; coverage?: 'complete' | 'partial' }
  | { kind: 'activation-order'; species: string; ability: string; relation: 'before' | 'after'; comparedToEffectiveSpeed: number; speedTieOrderLikelihood?: number; coverage?: 'complete' | 'partial' };

export type PokemonState = {
  species: string;
  hp: number;
  maxHp: number;
  alive: boolean;
  effectiveSpeed?: number;
  moves?: string[];
  boosts?: Partial<Record<'atk' | 'def' | 'spa' | 'spd' | 'spe', number>>;
  ability?: string;
};

export type Position = {
  p1: PokemonState[];
  p2: PokemonState[];
  reserves?: Record<'p1' | 'p2', PokemonState[]>;
  speedIncludesTailwind?: boolean;
  field: { trickRoomTurns: number; tailwindTurnsP1: number; tailwindTurnsP2: number };
};

export type InputFile = {
  schemaVersion: 1;
  format: '[Gen 9 Champions] VGC 2026 Reg M-D';
  simulatorRevision: string;
  dataSource: { name: string; period: string; checksum: string };
  player: 'p1' | 'p2';
  opponentSets: SetHypothesis[];
  evidence: Evidence[];
  position: Position;
  partialProfiles?: Array<{ species: string; knownMoves?: string[]; knownAbility?: string; knownItem?: string; evs?: null; nature?: string; source: string; frequency?: null; completeness: 'partial' }> ;
  candidateValues?: Array<{
    ownPair: string;
    opponentReply: string;
    setId: string;
    score: number;
    opponentReplyWeight: number;
  }>;
  search?: {
    ownChoices?: Array<{ id: string; protocol: string; weight: number }>;
    scenarios: Array<{ setId: string; battle: unknown; opponentChoices?: Array<{ id: string; protocol: string; weight: number }> }>;
    maxDepth?: number;
    timeMs?: number;
    nodeBudget?: number;
    samplesPerRound?: number;
    seed?: number;
  };
  openingScenarios?: Array<{
    setId: string;
    teams: Record<'p1' | 'p2', { team: unknown[]; picked: [number, number, number, number] }>;
  }>;
};





