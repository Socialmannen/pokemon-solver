declare module 'pokemon-showdown' {
  export class PRNG {
    constructor(seed: [number, number, number, number]);
    random(): number;
  }
  export class Battle {
    constructor(options: any);
    static fromJSON(state: unknown): Battle;
    toJSON(): unknown;
    makeRequest(type: string): void;
    spreadModify(baseStats: Record<string, number>, set: unknown): Record<string, number>;
    prng: PRNG;
    p1: any;
    p2: any;
    field: any;
    format: { id: string };
    dex: any;
    actions: any;
    turn: number;
    requestState: string;
    ended: boolean;
    winner?: string;
    log: string[];
    sentLogPos: number;
    validTargetLoc(loc: number, pokemon: unknown, target: string): boolean;
    choose(side: 'p1' | 'p2', input: string): boolean;
  }
  export class TeamValidator { constructor(format: string); validateTeam(team: unknown[]): string[] | null; validateSet(set: unknown, teamHas: Record<string, number>): string[] | null; }
  export const Dex: any;
}

declare module 'pokemon-showdown/dist/sim/battle.js' {
  export function extractChannelMessages(message: string, channels: number[]): Record<number, string[]>;
}
