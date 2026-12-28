export function leaseKeeper(
  source: string
): Promise<{ binary: string; stop(): Promise<void> }>
