// 檔案用途：為測試專用 Node 內建模組提供最小型別宣告，避免為了 testUtils 引入整包 @types/node。
// 所在層：test/testUtils；僅涵蓋 node:sqlite、node:fs、node:path、node:url 實際使用介面。
// 主要關聯：test/testUtils/fakeD1.ts 與 tsconfig.json（exclude @types/node）。

declare module "node:sqlite" {
  export class DatabaseSync {
    constructor(location: string)
    exec(sql: string): void
    prepare(sql: string): {
      get(...params: unknown[]): unknown
      all(...params: unknown[]): unknown[]
      run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint }
    }
  }
}

declare module "node:fs" {
  export function readdirSync(path: string): string[]
  export function readFileSync(path: string, encoding: "utf8"): string
}

declare module "node:path" {
  export function dirname(path: string): string
  export function join(...paths: string[]): string
}

declare module "node:url" {
  export function fileURLToPath(url: string | URL): string
}

declare module "node:module" {
  export function createRequire(url: string | URL): (id: string) => unknown
}

interface ImportMeta {
  readonly url: string
}
