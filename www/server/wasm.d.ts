/** A `.wasm` import is a build-time-compiled module: Workers can't compile wasm from bytes at
 *  runtime, so resvg's wasm is imported this way (`public-worker.ts`). */
declare module '*.wasm' {
  const module: WebAssembly.Module
  export default module
}
