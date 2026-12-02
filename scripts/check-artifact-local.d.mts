export function checkLocalSignin(
  artifact: string,
  deps: {
    fail: (message: string) => never;
    /** The executable that runs the artifact; the caller's own runtime by default. */
    runtime?: string;
  },
): Promise<{ skipped: string | undefined }>;
