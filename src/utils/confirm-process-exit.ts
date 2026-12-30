import { isRecord } from "./type-guards";

export const STDOUT_EXIT_GRACE_MS = 250;

export async function confirmProcessExit(
  exit: Promise<unknown>,
  name: string,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      exit,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${name} process exit was not confirmed`)),
          10_000,
        );
      }),
    ]);
    if (isRecord(result)) {
      if (result.error instanceof Error) throw result.error;
      if (
        (result.exitCode === null && result.exitSignal === null) ||
        (result.code === null && result.signal === null)
      ) {
        throw new Error(`${name} process exit was not confirmed`);
      }
    }
  } finally {
    clearTimeout(timer);
  }
}
