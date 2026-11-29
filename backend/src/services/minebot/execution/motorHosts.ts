/**
 * The native body behind each motor port, and the small memories keyed by the body (no imports here, so any file can use it without a cycle).
 *
 * Every skill run gets a new motor port (`createMotorPort`), so a `WeakMap` keyed by the port forgets everything by the next action
 * (11/29: the furnaces and tables laid in one action were never taken back by the next). A memory that must outlive one action is keyed by
 * the native body: use `BodyMap` / `BodySet`, which turn a port into its native body on every call.
 */
export const motorHosts = new WeakMap<object, object>();
/** The native body behind a motor port (the body itself when it is not a port). */
export function nativeActionHost<T extends object>(bot: T): T { return (motorHosts.get(bot) ?? bot) as T; }

/** A `WeakMap` keyed by the native body: the same entry from the body and from any port made from it. */
export class BodyMap<T> {
  private readonly map = new WeakMap<object, T>();
  get(bot: object): T | undefined { return this.map.get(nativeActionHost(bot)); }
  set(bot: object, value: T): this { this.map.set(nativeActionHost(bot), value); return this; }
  has(bot: object): boolean { return this.map.has(nativeActionHost(bot)); }
  delete(bot: object): boolean { return this.map.delete(nativeActionHost(bot)); }
}

/** A `WeakSet` keyed by the native body. */
export class BodySet {
  private readonly set = new WeakSet<object>();
  add(bot: object): this { this.set.add(nativeActionHost(bot)); return this; }
  has(bot: object): boolean { return this.set.has(nativeActionHost(bot)); }
  delete(bot: object): boolean { return this.set.delete(nativeActionHost(bot)); }
}
