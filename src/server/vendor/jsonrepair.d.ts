export declare class JSONRepairError extends Error {
  position: number;
  constructor(message: string, position: number);
}

export declare function jsonrepair(text: string): string;
