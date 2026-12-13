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

export function isQuorumFailed(err: unknown): err is QuorumFailed;
export function isQuorumCancelled(err: unknown): err is QuorumCancelled;
export function isQuorumTimeout(err: unknown): err is QuorumTimeout;

export type Provider<Args extends unknown[], T> = (
  signal: AbortSignal,
  ...args: Args
) => T | PromiseLike<T>;

export interface QuorumOptions<T> {
  /** Required matching votes. Defaults to a strict majority. */
  quorum?: number;
  /** Synchronous projection. Results or their keys are compared with Object.is. */
  key?: (value: T) => unknown;
  /** Abort each provider after this many milliseconds and discard its vote. */
  perAttemptTimeoutMs?: number;
  /** Reject the entire run with QuorumTimeout after this many milliseconds. */
  overallTimeoutMs?: number;
  /** Cancel calls made with this function when the signal aborts. */
  parentSignal?: AbortSignal;
}

export interface QuorumStartResult<T> {
  promise: Promise<T>;
  /** Returns true only if this call cancelled a pending run. */
  cancel(): boolean;
}

export interface QuorumFunction<Args extends unknown[], T> {
  (...args: Args): Promise<T>;
  start(...args: Args): QuorumStartResult<T>;
  /** Override the default parent signal for calls made with the returned function. */
  withSignal(signal: AbortSignal): (...args: Args) => Promise<T>;
}

/** Resolve with the first full value in the first group to reach quorum. */
export default function createQuorum<Args extends unknown[], T>(
  providers: Provider<Args, T> | readonly Provider<Args, T>[],
  options?: QuorumOptions<T>
): QuorumFunction<Args, T>;
