export type PackageManager = "bun" | "pnpm" | "npm" | "yarn";

export const packageManagers: readonly PackageManager[] = ["bun", "pnpm", "npm", "yarn"];

export interface CreateOptions {
  projectName: string;
  packageManager: PackageManager;
  install: boolean;
  /** Where the project directory is created. Defaults to the shell's. */
  cwd?: string;
  /**
   * The version range written into `package.json`.
   *
   * `latest` in a real run; the repository's own harness passes a tarball
   * path so a generated example is checked against the code in the branch
   * rather than against the last release.
   */
  heyoCrmVersion?: string;
}

export interface DetectedPackageManager {
  name: PackageManager;
  version?: string;
}
