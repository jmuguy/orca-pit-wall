// Just the piece of Node's API the worker uses, so `tsc` passes without @types/node.
declare module 'node:child_process' {
  export function execFile(
    file: string,
    args: readonly string[],
    options: { timeout?: number; maxBuffer?: number; env?: Record<string, string> },
    callback: (error: Error | null, stdout: string, stderr: string) => void
  ): unknown
}
