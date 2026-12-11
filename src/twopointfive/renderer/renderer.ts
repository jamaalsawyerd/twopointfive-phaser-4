/**
 * WebGL renderer facade for the 2.5D world: batching, camera, fog, textures, and draw stats.
 * The shader programs, materials, vertex layout, and batch buffer are owned by the TPFQuadBatch
 * render node (registered with Phaser's RenderNodeManager at runtime); this class drives it from
 * GameState.draw(): setCamera() then draw quads (tiles, entities) with the active material.
 */
import Quad from './quad.ts';
import type PerspectiveCamera from './perspective-camera.ts';
import type Phaser from 'phaser';
import type { TPFTexture, TPFQuadMaterial } from '~/twopointfive/types.ts';
import { TPFQuadBatchNode, TPF_QUAD_BATCH_NODE, DEFAULT_MATERIAL } from './tpf-quad-batch.ts';
import type { TPFMaterialConfig } from './tpf-quad-batch.ts';

/**
 * Phaser's typings declare glWrapper state arrays as typed arrays, but the runtime (and Phaser's
 * own WebGLGlobalParametersFactory) uses plain number arrays. Cast through this helper.
 */
function glState(state: object): Phaser.Types.Renderer.WebGL.WebGLGlobalParameters {
  return state as Phaser.Types.Renderer.WebGL.WebGLGlobalParameters;
}
export { glState };

interface TileMeshLike {
  length: number;
  texture: TPFTexture | null;
  buffer: Float32Array;
}

export interface FogState {
  color: number;
  near: number;
  far: number;
}

class Renderer {
  bufferSize: number;
  buffer: Float32Array;
  texture: TPFTexture | null;
  bufferIndex: number;
  gl: WebGLRenderingContext;
  drawCalls: number;
  _currentDrawCalls: number;
  _currentQuadCount: number;
  quadCount: number;
  depthTest: boolean;
  wireframe: boolean;
  fog: FogState | null;
  fullscreenFlags: Record<string, unknown>;
  canvas: HTMLCanvasElement | null;
  /** The Phaser renderer that owns the program/buffer wrappers. */
  phaserRenderer: Phaser.Renderer.WebGL.WebGLRenderer;
  /** The render node owning programs, materials, vertex layout, and the batch buffer. */
  node: TPFQuadBatchNode;
  /** 1x1 white texture used for untextured quads; injected by the plugin (Phaser's __WHITE). */
  whiteTexture: TPFTexture | null;
  width: number;
  height: number;
  /** Blend and depth-write state currently applied for the active material (see _applyMaterialState). */
  _additive: boolean;
  _depthWrite: boolean;

  constructor(
    canvasOrGL: HTMLCanvasElement | WebGLRenderingContext,
    phaserRenderer: Phaser.Renderer.WebGL.WebGLRenderer,
  ) {
    this.texture = null;
    this.bufferIndex = 0;
    this.gl = null!;
    this.drawCalls = 0;
    this._currentDrawCalls = 0;
    this._currentQuadCount = 0;
    this.quadCount = 0;
    this.depthTest = true;
    this.wireframe = false;
    this.fog = null;
    this.fullscreenFlags = {};
    this.canvas = null;
    this.width = 0;
    this.height = 0;
    this._additive = false;
    this._depthWrite = true;

    if (canvasOrGL && typeof (canvasOrGL as HTMLCanvasElement).getContext === 'function') {
      const canvas = canvasOrGL as HTMLCanvasElement;
      this.canvas = canvas;
      const webglOptions: WebGLContextAttributes = {
        alpha: false,
        premultipliedAlpha: false,
        antialias: false,
        stencil: false,
        preserveDrawingBuffer: true,
      };
      this.gl = (canvas.getContext('webgl', webglOptions) ||
        canvas.getContext('experimental-webgl', webglOptions)) as WebGLRenderingContext;
      this.setSize(canvas.width, canvas.height);
    } else if (canvasOrGL && (canvasOrGL as WebGLRenderingContext).canvas) {
      this.gl = canvasOrGL as WebGLRenderingContext;
      this.canvas = (canvasOrGL as WebGLRenderingContext).canvas as HTMLCanvasElement;
    } else if (canvasOrGL) {
      this.gl = canvasOrGL as WebGLRenderingContext;
      this.canvas = ((canvasOrGL as WebGLRenderingContext).canvas as HTMLCanvasElement) || null;
    }

    this.phaserRenderer = phaserRenderer;
    const nodes = phaserRenderer.renderNodes;
    if (!nodes.hasNode(TPF_QUAD_BATCH_NODE)) {
      // eslint-disable-next-line @typescript-eslint/no-unsafe-function-type
      nodes.addNodeConstructor(TPF_QUAD_BATCH_NODE, TPFQuadBatchNode as unknown as Function);
    }
    this.node = nodes.getNode(TPF_QUAD_BATCH_NODE) as TPFQuadBatchNode;
    this.node.init();
    this.bufferSize = this.node.bufferSize;
    this.buffer = this.node.buffer;
    // No GL state is set until prepare(): depth testing left on would break 2D drawing in the meantime.
    this.whiteTexture = null;
  }

  /** Registers a composable material (see TPFQuadBatchNode) usable via Quad.material. */
  registerMaterial(key: string, config: TPFMaterialConfig): void {
    this.node.registerMaterial(key, config);
  }

  setFog(color: number | false | undefined, near?: number, far?: number): void {
    this.flush();
    this.fog = color === false || typeof color === 'undefined' ? null : { color, near: near!, far: far! };
    this._applyFog();
  }

  /** Hands this renderer's fog to the render node, which every scene's renderer shares. */
  _applyFog(): void {
    if (!this.fog) {
      this.node.setFog(null);
      return;
    }
    const { color, near, far } = this.fog;
    const c1 = ((color & 0xff0000) >> 16) / 255;
    const c2 = ((color & 0x00ff00) >> 8) / 255;
    const c3 = ((color & 0x0000ff) >> 0) / 255;
    this.node.setFog({ color: [c1, c2, c3], near, far });
  }

  setSize(width: number, height: number): void {
    this.width = width;
    this.height = height;
    this.phaserRenderer.glWrapper.updateViewport(glState({ viewport: [0, 0, this.width, this.height] }));
  }

  /** Sets the clear color through Phaser's state tracker. */
  setClearColor(r: number, g: number, b: number, a: number): void {
    this.phaserRenderer.glWrapper.updateColorClearValue(glState({ colorClearValue: [r, g, b, a] }));
  }

  clear(color?: boolean, depth?: boolean, stencil?: boolean): void {
    // gl.clear honours the depth mask; a material that turned depth writes off must not stop the clear.
    if (depth) this._setDepthWrite(true);
    this.gl.clear(
      (color ? this.gl.COLOR_BUFFER_BIT : 0) |
        (depth ? this.gl.DEPTH_BUFFER_BIT : 0) |
        (stencil ? this.gl.STENCIL_BUFFER_BIT : 0),
    );
  }

  /** Gets GL and the shared render node ready for this renderer to draw a frame. */
  prepare(): void {
    // Phaser has bound its own textures since the last world pass, so don't trust the cached one.
    this.texture = null;
    this.phaserRenderer.glWrapper.updateDepthTest({ depthTest: this.depthTest });
    this._setBlend(false);
    this._setDepthWrite(true);
    this._applyFog(); // also activates the material
    this._applyMaterialState(this.node.activeMaterial);
    this.setClearColor(0, 0, 0, 1);
  }

  /**
   * Puts back the blend function and depth mask a material may have changed. Phaser tracks blend state
   * itself but not the depth mask, so the world pass calls this before handing GL back to Phaser.
   */
  restoreDefaultState(): void {
    this.flush();
    if (this._additive) this._setBlend(false);
    this._setDepthWrite(true);
  }

  /** Applies a material's blend, depth-test and depth-write settings. */
  _applyMaterialState(material: TPFQuadMaterial): void {
    const config = this.node.getMaterialConfig(material.key);
    const additive = config?.blend === 'additive';
    if (additive !== this._additive) this._setBlend(additive);
    this.phaserRenderer.glWrapper.updateDepthTest({ depthTest: config?.depthTest === false ? false : this.depthTest });
    this._setDepthWrite(config?.depthWrite !== false);
  }

  /**
   * Sets alpha or additive blending. Colours are straight alpha, but the target holds premultiplied alpha,
   * as Phaser expects of a texture, so both build up the target's alpha. Over an empty part of the world an
   * additive sprite therefore covers what is behind the world instead of adding to it: adding would need
   * the target's alpha left at 0, and Phaser draws nothing where a texture's alpha is 0.
   */
  _setBlend(additive: boolean): void {
    const gl = this.gl;
    this.phaserRenderer.glWrapper.updateBlend(
      glState({
        blend: {
          enabled: true,
          color: [0, 0, 0, 0],
          equation: [gl.FUNC_ADD, gl.FUNC_ADD],
          func: additive
            ? [gl.SRC_ALPHA, gl.ONE, gl.ONE, gl.ONE]
            : [gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA],
        },
      }),
    );
    this._additive = additive;
  }

  /** Raw gl.depthMask: Phaser's state tracker has no depth-mask entry, so it is restored by hand. */
  _setDepthWrite(write: boolean): void {
    if (write === this._depthWrite) return;
    this.gl.depthMask(write);
    this._depthWrite = write;
  }

  flush(): void {
    if (this.bufferIndex === 0) return;
    this._currentDrawCalls++;
    this._currentQuadCount += this.bufferIndex;
    this.node.upload(this.bufferIndex);
    this.gl.drawArrays(this.gl.TRIANGLES, 0, this.bufferIndex * Quad.VERTICES);
    this.bufferIndex = 0;
  }

  render(callback: (renderer: Renderer) => void): void {
    if (this.wireframe) this.clear(true, true, true);
    callback(this);
    this.flush();
    this.drawCalls = this._currentDrawCalls;
    this.quadCount = this._currentQuadCount;
    this._currentDrawCalls = 0;
    this._currentQuadCount = 0;
  }

  setCamera(camera: PerspectiveCamera): void {
    this.flush();
    this.node.setCamera(camera.view(), camera.projection());
    if (camera.depthTest !== this.depthTest) {
      this.depthTest = camera.depthTest;
      this.phaserRenderer.glWrapper.updateDepthTest({ depthTest: this.depthTest });
    }
  }

  setTexture(texture: TPFTexture | null): void {
    texture = texture || this.whiteTexture;
    if (!texture || texture === this.texture) return;
    this.flush();
    this.texture = texture;
    this.phaserRenderer.glTextureUnits.bind(texture, 0);
  }

  /** Activates a quad material (null means the default); flushes if the material changes. */
  setMaterial(material: TPFQuadMaterial | null): void {
    const next = material || DEFAULT_MATERIAL;
    const active = this.node.activeMaterial;
    if (next === active) return;
    // Same key with no per-quad uniforms renders identically — keep batching, don't flush.
    if (next.key === active.key && !next.uniforms && !active.uniforms) return;
    this.flush();
    this.node.activate(next);
    this._applyMaterialState(next);
  }

  pushQuad(quad: Quad): void {
    this.setMaterial(quad.material);
    this.setTexture(quad.texture);
    if (this.bufferIndex + 1 >= this.bufferSize) this.flush();
    quad.copyToBuffer(this.buffer, this.bufferIndex * Quad.SIZE);
    this.bufferIndex++;
  }

  pushMesh(mesh: TileMeshLike): void {
    this.flush();
    this.setMaterial(null);
    this.setTexture(mesh.texture);
    this._currentQuadCount += mesh.length;
    const polygonMode = this.wireframe ? this.gl.LINES : this.gl.TRIANGLES;
    // Meshes upload through the shared Phaser-managed buffer, in chunks if they exceed it.
    let offset = 0;
    while (offset < mesh.length) {
      const chunk = Math.min(mesh.length - offset, this.bufferSize);
      this.buffer.set(mesh.buffer.subarray(offset * Quad.SIZE, (offset + chunk) * Quad.SIZE));
      this.node.upload(chunk);
      this.gl.drawArrays(polygonMode, 0, chunk * Quad.VERTICES);
      this._currentDrawCalls++;
      offset += chunk;
    }
  }
}

export default Renderer;
