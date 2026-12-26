export interface CoreCoverageFile {
  readonly fnMap: Record<string, { readonly name: string }>;
  readonly f: Record<string, number>;
}

export interface CoreCoverageMap {
  files(): string[];
  fileCoverageFor(file: string): CoreCoverageFile;
}

export declare class CoreCoverageProvider {
  roots: string[];
  options: Record<string, unknown>;
  resolveOptions(): Record<string, unknown>;
  isCompiled(url: string): boolean;
  remapCompiledScript(script: { url: string; functions: unknown[] }): Promise<unknown>;
  convertCoverage(
    coverage: { result: unknown[] },
    project: unknown,
    environment?: unknown
  ): Promise<CoreCoverageMap>;
  generateReports(coverageMap: unknown, allTestsRun?: boolean): Promise<void>;
}
