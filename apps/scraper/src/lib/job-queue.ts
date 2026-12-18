/**
 * Serialises the scheduler's in-process heavy jobs.
 *
 * The scraper service runs Scryfall import, store sweeps, Game Locker, eBay and
 * market maintenance in one Node process. Starting them independently lets two
 * jobs build their own indexes and load their own caches at the same time — the
 * memory spike that used to OOM the service. Jobs now run one at a time; repeated
 * ticks for the same job while one is active or queued are coalesced into the one
 * already scheduled run. Queued jobs are ordered by priority (lower number first),
 * then FIFO, so a light fast-store tick can jump ahead of queued slow lanes without
 * interrupting the job already running.
 */
interface QueuedJob {
  name: string;
  task: () => Promise<void>;
  priority: number;
  seq: number;
  resolve: () => void;
  reject: (err: unknown) => void;
}

export class SerialJobQueue {
  private running = false;
  private activeName: string | null = null;
  private readonly tasks: QueuedJob[] = [];
  private readonly queuedNames = new Set<string>();
  private seq = 0;

  constructor(private readonly onCoalesced?: (name: string) => void) {}

  run(
    name: string,
    task: () => Promise<void>,
    options: { coalesce?: boolean; priority?: number } = {},
  ): Promise<void> {
    const coalesce = options.coalesce ?? true;
    if (coalesce && (this.activeName === name || this.queuedNames.has(name))) {
      this.onCoalesced?.(name);
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      this.tasks.push({
        name,
        task,
        priority: options.priority ?? 0,
        seq: this.seq++,
        resolve,
        reject,
      });
      this.tasks.sort((a, b) => a.priority - b.priority || a.seq - b.seq);
      this.queuedNames.add(name);
      void this.drain();
    });
  }

  private async drain(): Promise<void> {
    if (this.running) return;
    const next = this.tasks.shift();
    if (!next) return;
    this.running = true;
    this.activeName = next.name;
    this.queuedNames.delete(next.name);
    try {
      await next.task();
      next.resolve();
    } catch (err) {
      next.reject(err);
    } finally {
      this.running = false;
      this.activeName = null;
      void this.drain();
    }
  }

  /** Exposed for diagnostics and tests. */
  get state(): { active: string[]; queued: string[] } {
    return {
      active: this.activeName ? [this.activeName] : [],
      queued: this.tasks.map((task) => task.name),
    };
  }
}
