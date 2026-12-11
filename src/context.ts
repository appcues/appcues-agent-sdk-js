// A context manager on the runtime's AsyncLocalStorage, so the turn's span stays active across
// `await`. Nothing here imports a Node built-in: AsyncLocalStorage comes from the global (Vercel
// Edge) or from `process.getBuiltinModule` (every Node the package supports, and Cloudflare Workers
// with nodejs_compat).
import { ROOT_CONTEXT, type Context, type ContextManager } from "@opentelemetry/api";

interface Storage {
  getStore(): Context | undefined;
  run<R>(store: Context, fn: () => R): R;
  // Not in Workers' AsyncLocalStorage.
  disable?(): void;
}
type StorageClass = new () => Storage;

function findStorage(): StorageClass | null {
  const global = globalThis as {
    AsyncLocalStorage?: StorageClass;
    process?: { getBuiltinModule?: (name: string) => { AsyncLocalStorage?: StorageClass } | undefined };
  };
  if (typeof global.AsyncLocalStorage === "function") return global.AsyncLocalStorage;
  try {
    const builtin = global.process?.getBuiltinModule?.("node:async_hooks")?.AsyncLocalStorage;
    return typeof builtin === "function" ? builtin : null;
  } catch {
    return null;
  }
}

/** The context manager for `startTracing()`, or null where the runtime has no AsyncLocalStorage. */
export function asyncContextManager(): ContextManager | null {
  const Storage = findStorage();
  return Storage ? new AsyncLocalStorageContextManager(new Storage()) : null;
}

class AsyncLocalStorageContextManager implements ContextManager {
  #storage: Storage;

  constructor(storage: Storage) {
    this.#storage = storage;
  }

  active(): Context {
    return this.#storage.getStore() ?? ROOT_CONTEXT;
  }

  with<A extends unknown[], F extends (...args: A) => ReturnType<F>>(context: Context, fn: F, thisArg?: ThisParameterType<F>, ...args: A): ReturnType<F> {
    return this.#storage.run(context, () => fn.call(thisArg, ...args));
  }

  bind<T>(context: Context, target: T): T {
    if (typeof target !== "function") return target;
    const run = (fn: (...args: unknown[]) => unknown, self: unknown, args: unknown[]) => this.with(context, () => fn.apply(self, args));
    const fn = target as unknown as (...args: unknown[]) => unknown;
    return function (this: unknown, ...args: unknown[]) {
      return run(fn, this, args);
    } as unknown as T;
  }

  enable(): this {
    return this;
  }

  disable(): this {
    this.#storage.disable?.();
    return this;
  }
}
