/**
 * The 2.5D world as a Phaser Game Object. The engine draws the level and entities, depth-tested, into
 * a texture, and this Image shows that texture in the scene.
 */
import Phaser from 'phaser';
import type { TPFResolvedView } from './types.ts';
import type { TwoPointFiveScenePlugin } from './two-point-five-plugin.ts';

/**
 * An Image of the 2.5D world, made by `scene.tpf.createWorldImage()`. It covers the world's rectangle
 * of the view and follows it on resizes and setView(). Everything an Image can do applies to the whole
 * world: depth, alpha, tint, blend modes, masks, filters, and camera effects such as shake and zoom.
 *
 * The texture is transparent wherever nothing is drawn, so what the scene has behind the Image shows.
 */
class TpfWorldImage extends Phaser.GameObjects.Image {
  /** What the world renders into, depth buffer included. Null without WebGL, where nothing shows. */
  worldContext: Phaser.Renderer.WebGL.DrawingContext | null;
  _tpf: TwoPointFiveScenePlugin;
  _renderedFrame: number;

  constructor(scene: Phaser.Scene, tpf: TwoPointFiveScenePlugin) {
    const renderer = scene.game.renderer;
    const view = tpf.getView();
    let context: Phaser.Renderer.WebGL.DrawingContext | null = null;
    let texture: Phaser.Textures.Texture | null = null;
    if (renderer instanceof Phaser.Renderer.WebGL.WebGLRenderer) {
      context = new Phaser.Renderer.WebGL.DrawingContext(renderer, {
        width: view.internal.width,
        height: view.internal.height,
        depthBuffer: true,
        autoClear: [true, true, false],
        clearColor: [0, 0, 0, 0],
      });
      const glTexture = context.texture as unknown as Phaser.Renderer.WebGL.Wrappers.WebGLTextureWrapper;
      texture = scene.textures.addGLTexture(`__tpf_world_${scene.sys.settings.key}`, glTexture);
    }

    super(scene, 0, 0, texture ?? '__DEFAULT');
    this.type = 'TpfWorldImage';
    this.worldContext = context;
    this._tpf = tpf;
    this._renderedFrame = -1;

    // Scroll is the engine camera's business; a scene camera that scrolls must not drag the world along.
    this.setOrigin(0).setScrollFactor(0);
    if (context) {
      // Before every other step, so that it runs once, ahead of any filters, whose steps come later.
      this.addRenderStep(drawWorldStep, 0);
    } else {
      this.setVisible(false);
    }
    this.layout(view);
  }

  /** Fits the Image to the view's world rectangle and its texture to the view's internal resolution. */
  layout(view: TPFResolvedView): void {
    const context = this.worldContext;
    if (!context) return;
    const { width, height } = view.internal;
    if (context.width !== width || context.height !== height) {
      context.resize(width, height);
      this.frame.source.updateSize(width, height);
      this.frame.setSize(width, height);
      this.setSizeToFrame();
      this.updateDisplayOrigin();
    }
    // Resizing resets both. Phaser repeats power-of-two textures, which would bleed at the edges here.
    const { LINEAR, NEAREST } = Phaser.Textures.FilterMode;
    this.texture.setFilter(view.filter === 'linear' ? LINEAR : NEAREST);
    this.texture.setWrap(Phaser.Textures.WrapMode.CLAMP_TO_EDGE);
    this.setPosition(view.world.x, view.world.y).setDisplaySize(view.world.width, view.world.height);
  }

  /** Draws the world into the texture: once per game frame, however many cameras show the Image. */
  drawWorld(): void {
    const frame = this.scene.game.loop.frame;
    if (!this.worldContext || frame === this._renderedFrame) return;
    this._renderedFrame = frame;
    // Finishes Phaser's pending batch, then binds and clears the texture. Whatever Phaser draws next
    // binds its own context again, so there is nothing to restore.
    this.worldContext.use();
    this._tpf.renderWorld();
    this.worldContext.release();
  }

  preDestroy(): void {
    if (!this.worldContext) return;
    this.texture.destroy();
    this.worldContext.destroy();
    this.worldContext = null;
  }
}

/** Render step: draws the world, then goes on to the Image's own steps (filters, if any, and itself). */
const drawWorldStep: Phaser.Types.GameObjects.RenderWebGLStep = (
  renderer,
  gameObject,
  drawingContext,
  parentMatrix,
  renderStep = 0,
  displayList,
  displayListIndex,
) => {
  (gameObject as TpfWorldImage).drawWorld();
  gameObject.renderWebGLStep(
    renderer,
    gameObject,
    drawingContext,
    parentMatrix,
    renderStep + 1,
    displayList,
    displayListIndex,
  );
};

export default TpfWorldImage;
