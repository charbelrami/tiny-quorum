export interface QuorumAttemptError {
  /** Zero-based index in the provider list. */
  index: number;
  stage: "provider" | "key" | "timeout";
  /** Original thrown value or the attempt's TimeoutError. */
  cause: unknown;
}

export class QuorumFailed extends Error {
  name: "QuorumFailed";
  code: "E_QUORUM_FAILED";
  quorum: number;
  /** Vote counts at failure, largest first. Results and keys are omitted. */
  counts: number[];
  /** Observed failures in provider order. Excludes aborted pending attempts. */
  errors: QuorumAttemptError[];
  constructor(quorum: number, counts: number[], errors: QuorumAttemptError[]);
}

export class QuorumCancelled extends Error {
  name: "QuorumCancelled";
  code: "E_QUORUM_CANCELLED";
  cause?: unknown;
  constructor(message?: string, options?: { cause?: unknown });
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

export interface QuorumOptions<T, Key = unknown> {
  /** First group to reach this many votes wins. Defaults to a strict majority. */
  quorum?: number;
  /** Synchronous projection. Results or their keys are compared with Object.is. */
  key?: (value: T) => Key extends PromiseLike<unknown> ? never : Key;
  /** Abort each provider after this many milliseconds and discard its vote. */
  perAttemptTimeoutMs?: number;
  /** Reject the entire run with QuorumTimeout after this many milliseconds. */
  overallTimeoutMs?: number;
  /** Cancel calls made with this function when the signal aborts. */
  parentSignal?: AbortSignal;
}

export interface QuorumStartResult<T> {
  promise: Promise<T>;
  /** Cancel pending work and preserve the reason as QuorumCancelled.cause. */
  cancel(reason?: unknown): boolean;
}

export interface QuorumFunction<Args extends unknown[], T> {
  (...args: Args): Promise<T>;
  start(...args: Args): QuorumStartResult<T>;
  /** Override the default parent signal for calls made with the returned function. */
  withSignal(signal: AbortSignal): QuorumFunction<Args, T>;
}

/** Resolve with the first full value in the first group to reach quorum. */
export default function createQuorum<Args extends unknown[], T, Key = unknown>(
  providers: Provider<Args, T> | readonly Provider<Args, T>[],
  options?: QuorumOptions<T, Key>
): QuorumFunction<Args, T>;
