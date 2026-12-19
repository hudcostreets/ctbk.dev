let supported: boolean | undefined

/** Whether this browser can create a WebGL context. Cloudflare Browser
 *  Rendering (the `/og.jpg` renderer) can't, so a GL map never initializes
 *  there and must not hold up a capture's readiness. */
export function hasWebGL(): boolean {
  if (supported === undefined) {
    const canvas = document.createElement('canvas')
    const gl = canvas.getContext('webgl2') ?? canvas.getContext('webgl')
    gl?.getExtension('WEBGL_lose_context')?.loseContext()
    supported = !!gl
  }
  return supported
}
