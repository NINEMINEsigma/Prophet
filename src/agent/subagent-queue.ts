export const defaultSubagentConcurrency = 4;

export function isSubagentConcurrency(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export class SubagentQueue {
  private active = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(private readonly concurrency: () => number) {}

  drain() {
    const configured = this.concurrency();
    const limit = isSubagentConcurrency(configured) ? configured : defaultSubagentConcurrency;
    while (this.waiting.length && (limit === 0 || this.active < limit)) this.waiting.shift()!();
  }

  run<T>(signal: AbortSignal, task: () => Promise<T>): Promise<T> {
    return new Promise((resolve, reject) => {
      signal.throwIfAborted();
      const cancel = () => {
        const index = this.waiting.indexOf(start);
        if (index !== -1) this.waiting.splice(index, 1);
        reject(signal.reason);
      };
      const start = async () => {
        signal.removeEventListener("abort", cancel);
        this.active++;
        try {
          signal.throwIfAborted();
          resolve(await task());
        } catch (error) {
          reject(error);
        } finally {
          this.active--;
          this.drain();
        }
      };
      signal.addEventListener("abort", cancel, { once: true });
      this.waiting.push(start);
      this.drain();
    });
  }
}
