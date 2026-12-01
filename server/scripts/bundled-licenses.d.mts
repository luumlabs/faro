export function bundledPackages(map: { sources?: string[] }, own?: string): string[]
export function keepBundledLicenses(options: { mapFile: string; find: (name: string) => string | null | undefined; outDir: string; own?: string }): string[]
