type Level = 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal';

declare function createLogger(options?: createLogger.Options): createLogger.Logger;

declare namespace createLogger {
  interface Destination { write(text: string): unknown; flush?(): void }
  interface Options {
    level?: Level | 'silent';
    base?: Record<string, unknown>;
    redact?: string[];
    serializers?: Record<string, (value: any) => unknown>;
    pretty?: boolean;
    formatter?: (record: Record<string, any>) => string;
    file?: string;
    destination?: Destination;
    streams?: { level?: Level; destination: Destination }[];
    sync?: boolean;
  }
  type LogFn = (...args: unknown[]) => void;
  interface Logger extends Record<Level, LogFn> {
    level: Level | 'silent';
    silent: LogFn;
    isLevelEnabled(level: Level): boolean;
    child(bindings?: Record<string, unknown>, options?: { level?: Level | 'silent' }): Logger;
    withContext<T>(fields: Record<string, unknown>, fn: () => T): T;
    flush(): void;
    close(): void;
  }
  const createLogger: (options?: Options) => Logger;
  function httpLogger(logger: Logger): (req: any, res: any, next: () => void) => void;
}

export = createLogger;
