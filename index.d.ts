export class QuorumFailed extends Error {
  name: "QuorumFailed";
  code: "E_QUORUM_FAILED";
  constructor(message?: string);
}

export class QuorumCancelled extends Error {
  name: "QuorumCancelled";
  code: "E_QUORUM_CANCELLED";
  constructor(message?: string);
}

export class QuorumTimeout extends Error {
  name: "QuorumTimeout";
  code: "E_QUORUM_TIMEOUT";
  constructor(message?: string);
}

export interface QuorumOptions<T, K = unknown> {
  quorum?: number; // number of matching results required to settle
  key?: (value: T) => K | unknown; // projection used to group equal results; prefer stable primitives
  perAttemptTimeoutMs?: number; // abort a single attempt after this duration
  overallTimeoutMs?: number; // abort the whole operation after this duration
  parentSignal?: AbortSignal; // optional parent signal to chain aborts
}

export interface QuorumStartResult<T> {
  promise: Promise<T>;
  cancel(): boolean;
}

export type QuorumFunction<TArgs extends any[], T> = ((
  ...args: TArgs
) => Promise<T>) & {
  start(...args: TArgs): QuorumStartResult<T>;
  withSignal(parentSignal: AbortSignal): (...args: TArgs) => Promise<T>;
};

declare function createQuorum<TArgs extends any[], T, K = unknown>(
  factories: (signal: AbortSignal, ...args: TArgs) => Promise<T> | T,
  options?: QuorumOptions<T, K>
): QuorumFunction<TArgs, T>;
declare function createQuorum<TArgs extends any[], T, K = unknown>(
  factories: Array<(signal: AbortSignal, ...args: TArgs) => Promise<T> | T>,
  options?: QuorumOptions<T, K>
): QuorumFunction<TArgs, T>;
export default createQuorum;

export function isQuorumFailed(
  err: unknown
): err is QuorumFailed & { code: "E_QUORUM_FAILED" };

export function isQuorumCancelled(
  err: unknown
): err is QuorumCancelled & { code: "E_QUORUM_CANCELLED" };

export function isQuorumTimeout(
  err: unknown
): err is QuorumTimeout & { code: "E_QUORUM_TIMEOUT" };
