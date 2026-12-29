export declare function absoluteSource(
  source: string,
  mapPath: string,
  sourceRoot?: string
): string;
export declare function absoluteSourceMap<T extends Record<string, unknown>>(
  map: T,
  mapPath: string
): T;
export declare function rewriteTestBuildSourceMaps(distDir: string, originalDir?: string): void;
