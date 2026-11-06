// Vite 资源后缀导入的类型声明（`?url` / `?raw`）。
// pdfjs-dist 的 worker 以 `pdf.worker.min.mjs?url` 引用，需要这行 TS 才放行。
declare module '*?url' {
  const src: string
  export default src
}

declare module '*?raw' {
  const content: string
  export default content
}
