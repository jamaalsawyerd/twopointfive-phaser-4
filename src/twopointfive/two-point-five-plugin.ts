/**
 * Phaser integration: the global plugin and the scene plugin (scene.tpf). The scene plugin loads levels,
 * runs entity updates from the Phaser scene lifecycle, and renders the world for its TpfWorldImage.
 */
import Phaser from 'phaser';
import * as TPF from './index.ts';
import type { ImageInfo, TilesetInfo, EntityContext, TPFTexture, TPFViewConfig, TPFResolvedView } from './types.ts';
import { DEFAULT_VIEW_STATE, mergeViewConfig, resolveView } from './view.ts';
import type { TPFViewState } from './view.ts';
import type { LightMapPixels } from './world/light-map.ts';
import type Renderer from './renderer/renderer.ts';
import type PerspectiveCamera from './renderer/perspective-camera.ts';
import type GameState from './game.ts';
import type { GameContext } from './game.ts';
import { LegacyEntityDisplayAdapter } from './entity-display-adapter.ts';
import type { TPFEntityDisplayAdapter } from './entity-display-adapter.ts';
import TwoPointFiveInputController from './input-controller.ts';
import { LegacyWebGLRenderAdapter } from './render-adapter.ts';
import TwoPointFiveSoundController from './sound-controller.ts';
import TwoPointFiveTimeController from './time-controller.ts';
import TpfWorldImage from './world-image.ts';
import type { TPFRenderAdapter } from './render-adapter.ts';
import type Animation from './animation.ts';
import type TPFEntity from './entity.ts';

// Augment Phaser.Scene so `this.tpf` is typed
declare module 'phaser' {
  interface Scene {
    tpf: TwoPointFiveScenePlugin;
  }
}

type PhaserTextureInput =
  | string
  | Phaser.Textures.Texture
  | { getSourceImage?(): HTMLImageElement | HTMLCanvasElement };

/**
 * Global plugin: registers the scene plugin and exposes TPF.
 */
class TwoPointFivePlugin extends Phaser.Plugins.BasePlugin {
  TPF: typeof TPF;
  /**
   * View configuration supplied as plugin boot data, applied by each scene plugin before its first
   * frame. Configuring here rather than in `create()` avoids a frame rendered at default settings:
   *
   *   plugins: { global: [{ key: 'TwoPointFivePlugin', plugin: TwoPointFivePlugin, start: true,
   *                         data: { view: { fov: 90 } } }] }
   */
  viewConfig: TPFViewConfig | null;

  constructor(pluginManager: Phaser.Plugins.PluginManager) {
    super(pluginManager);
    this.viewConfig = null;
    if (!pluginManager.get('TwoPointFiveScenePlugin')) {
      pluginManager.registerGameObject('twopointfive', function (this: Phaser.GameObjects.GameObjectFactory) {
        return this;
      });
      pluginManager.installScenePlugin(
        'TwoPointFiveScenePlugin',
        // eslint-disable-next-line @typescript-eslint/no-unsafe-function-type
        TwoPointFiveScenePlugin as unknown as Function,
        'tpf',
        undefined,
      );
    }
    this.TPF = TPF;
  }

  /** Receives the `data` object from the game config's plugin entry. */
  init(data?: { view?: TPFViewConfig } | null): void {
    if (data?.view) this.viewConfig = data.view;
  }
}

/**
 * Scene plugin: provides scene.tpf with loadLevel, update, draw, camera, etc.
 */
class TwoPointFiveScenePlugin extends Phaser.Plugins.ScenePlugin {
  declare game: Phaser.Game;
  declare scene: Phaser.Scene;

  renderer: Renderer | null;
  camera: PerspectiveCamera | null;
  gameState: GameState | null;
  entityClasses: Record<
    string,
    new (x: number, y: number, settings: Record<string, unknown>, context: EntityContext) => TPFEntity
  >;
  tilesets: Record<string, TilesetInfo>;
  lightMapPixels: Record<string, LightMapPixels>;
  _gameContext: GameContext | null;
  /** Downward acceleration of every entity, scaled by its gravityFactor. Changes apply from the next step. */
  gravity: number;
  /**
   * Longest simulation step in seconds. A slow frame (or a tab returning from the background) advances
   * entities by at most this much, as Impact's Timer.maxStep did; fast movers and traces assume it.
   */
  maxTick: number;
  sectorSize: number;
  /**
   * Emits `viewchange` with the resolved view whenever the view changes, from a canvas resize or
   * from setView(). Subscribe to lay out HUD elements instead of recomputing sizes by hand:
   *   scene.tpf.events.on('viewchange', (view) => icon.setPosition(view.world.x + 16, ...));
   *
   * Listeners are cleared on scene shutdown, because they normally close over Game Objects that the
   * shutdown destroys. Subscribe from create() so a restarted scene re-subscribes with fresh ones.
   */
  events: Phaser.Events.EventEmitter;
  _viewState: TPFViewState;
  _resolvedView: TPFResolvedView | null;
  backgroundAnims: Record<string, Record<number, Animation>>;
  renderAdapter: TPFRenderAdapter;
  entityDisplayAdapter: TPFEntityDisplayAdapter;
  inputController: TwoPointFiveInputController | null;
  soundController: TwoPointFiveSoundController | null;
  timeController: TwoPointFiveTimeController | null;
  worldImage: TpfWorldImage | null;
  /** The camera draw() shows the world through. */
  _drawCamera: Phaser.Cameras.Scene2D.Camera | null;
  /** Set once the scene uses the engine; see enable(). */
  _enabled: boolean;

  constructor(scene: Phaser.Scene, pluginManager: Phaser.Plugins.PluginManager, pluginKey: string) {
    super(scene, pluginManager, pluginKey);
    this.game = scene.game;
    this.scene = scene;
    this.renderer = null;
    this.camera = null;
    this.gameState = null;
    this.entityClasses = {};
    this.tilesets = {};
    this.lightMapPixels = {};
    this._gameContext = null;
    this.gravity = 4;
    this.maxTick = 0.05;
    this.sectorSize = 4;
    this.events = new Phaser.Events.EventEmitter();
    this._viewState = { ...DEFAULT_VIEW_STATE };
    this._resolvedView = null;
    this.backgroundAnims = {};
    this.renderAdapter = new LegacyWebGLRenderAdapter();
    this.entityDisplayAdapter = new LegacyEntityDisplayAdapter();
    this.inputController = null;
    this.soundController = null;
    this.timeController = null;
    this.worldImage = null;
    this._drawCamera = null;
    this._enabled = false;
  }

  // boot() runs only once per scene (Phaser registers it via once(BOOT)). Per-run state that
  // shutdown() tears down is set up in _onSceneStart, which fires on every start including
  // scene.restart(); otherwise restarting leaves the postupdate listener and controllers gone,
  // which freezes entity simulation (e.g. the player can't move after dying and restarting).
  /**
   * Field of view in degrees, on the axis given by the view's `fovAxis` (vertical by default).
   * Backed by setView(), so assigning it applies immediately rather than waiting for a resize.
   */
  get fov(): number {
    return this._viewState.fov;
  }

  set fov(value: number) {
    this.setView({ fov: value });
  }

  /**
   * Updates the view. Fields not named are left alone, so `setView({ fov: 90 })` changes only the
   * field of view. Applies immediately and emits `viewchange` if anything actually changed.
   */
  setView(config: TPFViewConfig): TPFResolvedView {
    this._viewState = mergeViewConfig(this._viewState, config);
    return this._applyView();
  }

  /**
   * The current resolved view: canvas size, the world's rectangle within it, the resolution the
   * world renders at, and the effective vertical/horizontal field of view in degrees.
   */
  getView(): TPFResolvedView {
    if (!this._resolvedView) this._resolvedView = this._resolveCurrentView();
    return this._resolvedView;
  }

  _resolveCurrentView(): TPFResolvedView {
    return resolveView(this._viewState, this.game.scale.width, this.game.scale.height);
  }

  /**
   * Recomputes the resolved view and pushes it to the renderer and camera. Emits `viewchange` only
   * when the result differs, so per-frame or no-op calls stay quiet.
   */
  _applyView(): TPFResolvedView {
    const previous = this._resolvedView;
    const view = this._resolveCurrentView();
    this._resolvedView = view;

    if (this.renderer) this.renderer.setSize(view.internal.width, view.internal.height);
    if (this.camera) this.camera.updateProjection(view.fov.vertical, view.aspect, view.near, view.far);

    if (!previous || JSON.stringify(previous) !== JSON.stringify(view)) {
      this.worldImage?.layout(view);
      this.events.emit('viewchange', view);
    }
    return view;
  }

  boot(): void {
    const bootConfig = (this.pluginManager.get('TwoPointFivePlugin') as TwoPointFivePlugin | null)?.viewConfig;
    if (bootConfig) this._viewState = mergeViewConfig(this._viewState, bootConfig);

    this.scene.sys.events.on('start', this._onSceneStart, this);
    this.scene.sys.events.on('shutdown', this.shutdown, this);
    this.scene.sys.events.on('destroy', this.destroy, this);
  }

  /**
   * Switches the engine on for this scene: creates the renderer, camera and game state, and from then
   * on (including after restarts) runs entity updates, input, sound and the timer clock with the scene.
   * Every scene gets a plugin instance, but only scenes that use the 2.5D world should pay for it, or
   * capture the mouse when clicked, so nothing starts until a scene calls this. getRenderer(), createWorldImage(), loadLevel() and the other entry points call it.
   */
  enable(): void {
    if (this._enabled) return;
    this._enabled = true;
    const gl = (this.game.renderer as Phaser.Renderer.WebGL.WebGLRenderer | null)?.gl;
    if (gl) this._initRenderer(gl);
    // Enabled from preload() or create(): the scene's start event has already fired.
    const status = this.scene.sys.settings.status;
    if (status >= Phaser.Scenes.START && status < Phaser.Scenes.SHUTDOWN) this._startRun();
  }

  _onSceneStart(): void {
    if (this._enabled) this._startRun();
  }

  /** Per-run state, torn down by shutdown() and set up again on every (re)start. */
  _startRun(): void {
    this.scene.sys.events.off('preupdate', this._onScenePreUpdate, this);
    this.scene.sys.events.on('preupdate', this._onScenePreUpdate, this);
    this.scene.sys.events.off('postupdate', this._onScenePostUpdate, this);
    this.scene.sys.events.on('postupdate', this._onScenePostUpdate, this);
    if (!this.inputController) this.inputController = new TwoPointFiveInputController(this.scene);
    if (!this.soundController) this.soundController = new TwoPointFiveSoundController(this.scene);
    if (!this.timeController) this.timeController = new TwoPointFiveTimeController(this.scene);
    this.timeController.bind();
    this.scene.scale.off('resize', this._onResize, this);
    this.scene.scale.on('resize', this._onResize, this);
    // The canvas may have been resized while the scene was stopped.
    this._applyView();
  }

  _initRenderer(gl: WebGLRenderingContext): void {
    if (this.renderer) return;
    const globalPlugin = this.pluginManager.get('TwoPointFivePlugin') as TwoPointFivePlugin | null;
    const tpf = globalPlugin?.TPF ? globalPlugin.TPF : TPF;
    this.renderer = new tpf.Renderer(gl, this.game.renderer as Phaser.Renderer.WebGL.WebGLRenderer);
    this.renderer.whiteTexture = this._getTextureWrapper('__WHITE');
    const view = this._resolveCurrentView();
    this.renderer.setSize(view.internal.width, view.internal.height);
    this.camera = new tpf.PerspectiveCamera(view.fov.vertical, view.aspect, view.near, view.far);
    this.camera.depthTest = true;
    this.gameState = new tpf.GameState(this._getGameContext());
    this._applyView();
  }

  _getGameContext(): GameContext {
    if (this._gameContext) {
      this._gameContext.renderer = this.renderer;
      this._gameContext.camera = this.camera;
      this._gameContext.displayAdapter = this.entityDisplayAdapter;
      this._gameContext.gravity = this.gravity;
      return this._gameContext;
    }
    this._gameContext = {
      renderer: this.renderer,
      camera: this.camera,
      entityClasses: this.entityClasses,
      backgroundAnims: this.backgroundAnims,
      displayAdapter: this.entityDisplayAdapter,
      gravity: this.gravity,
      tick: 1 / 60,
      getTileset: (name: string) => this.tilesets[name] || null,
      getLightMapPixels: (name: string) => this.lightMapPixels[name] || null,
      // True horizontal FOV, not fov * aspect: that approximation over-estimates above aspect 1.0
      // (harmless over-draw) but under-estimates below it, which culls sectors that are still on
      // screen and makes geometry pop at the left and right edges in tall viewports.
      horizontalFov: () => this.getView().fov.horizontal,
    };
    return this._gameContext;
  }

  _onResize(): void {
    if (!this.renderer || !this.camera) return;
    this._applyView();
  }

  registerEntityClass(
    typeName: string,
    Class: new (x: number, y: number, settings: Record<string, unknown>, context: EntityContext) => TPFEntity,
  ): void {
    this.entityClasses[typeName] = Class;
  }

  _resolveSourceImage(imageOrTexture: PhaserTextureInput): HTMLImageElement | HTMLCanvasElement | null {
    const texture = typeof imageOrTexture === 'string' ? this.scene.textures.get(imageOrTexture) : imageOrTexture;
    const img =
      'getSourceImage' in texture && texture.getSourceImage
        ? (texture.getSourceImage() as HTMLImageElement | HTMLCanvasElement)
        : (texture as unknown as HTMLImageElement);
    return img || null;
  }

  /** Returns the Phaser-managed GL texture wrapper for a texture key or Texture object. */
  _getTextureWrapper(keyOrTexture: PhaserTextureInput): TPFTexture | null {
    const texture =
      typeof keyOrTexture === 'string'
        ? this.scene.textures.exists(keyOrTexture)
          ? this.scene.textures.get(keyOrTexture)
          : null
        : (keyOrTexture as Phaser.Textures.Texture);
    const source = texture && 'source' in texture ? texture.source[0] : null;
    return source?.glTexture || null;
  }

  /**
   * Registers a tileset under the name level layers use for it (their `tilesetName`). `tilesize` is
   * the tile size in the image, which the seam expansion needs; it must match the level's layers.
   */
  setTileset(name: string, imageOrTexture: PhaserTextureInput, tilesize = 64): TilesetInfo | null {
    if (!this.getRenderer()) return null;
    const img = this._resolveSourceImage(imageOrTexture);
    if (!img) return null;
    const globalPlugin = this.pluginManager.get('TwoPointFivePlugin') as TwoPointFivePlugin | null;
    const tpf = globalPlugin?.TPF ? globalPlugin.TPF : TPF;
    const expanded = tpf.expandSeams(img as HTMLImageElement, tilesize);
    // The seam-expanded canvas is registered with Phaser's TextureManager so the GL texture is
    // Phaser-managed (context-loss safe). Textures persist across scene restarts, so reuse the key.
    let texture: TPFTexture | null = null;
    if (expanded.canvas) {
      const seamKey = `__tpf_seams_${name}`;
      if (!this.scene.textures.exists(seamKey)) {
        this.scene.textures.addCanvas(seamKey, expanded.canvas);
      }
      texture = this._getTextureWrapper(seamKey);
    }
    if (!texture) texture = this._getTextureWrapper(imageOrTexture);
    if (!texture) return null;
    this.tilesets[name] = {
      texture,
      width: img.width,
      height: img.height,
      textureWidth: expanded.textureWidth || img.width,
      textureHeight: expanded.textureHeight || img.height,
      seamsExpanded: expanded.seamsExpanded,
    };
    return this.tilesets[name];
  }

  setLightMapPixels(name: string, imageData: LightMapPixels): void {
    this.lightMapPixels[name] = imageData;
  }

  loadLevel(data: import('./types.ts').LevelData): void {
    this.enable();
    if (!this.gameState) return;
    // The entities it spawns start timers, and a scene that has been loading may not have the clock.
    this.timeController?.bind();
    this.gameState.context = this._getGameContext();
    this.gameState.sectorSize = this.sectorSize;
    this.gameState.loadLevel(data);
  }

  /** Another scene's clock may be bound: see TwoPointFiveTimeController. */
  _onScenePreUpdate(): void {
    this.timeController?.bind();
  }

  _onScenePostUpdate(_time: number, delta: number): void {
    this.update(delta);
  }

  update(delta?: number): void {
    if (!this.gameState?.entities) return;
    const tick = Math.min((delta || this.game.loop.delta) / 1000, this.maxTick);
    this.timeController?.step(tick);
    const ctx = this.gameState.context;
    ctx.tick = tick;
    ctx.gravity = this.gravity;
    const entities = this.gameState.entities.slice();
    for (let i = 0; i < entities.length; i++) {
      const ent = entities[i];
      if (!ent._killed && ent.update) {
        ent.context.tick = tick;
        ent.context.gravity = this.gravity;
        ent.update();
      }
    }
    this.gameState.checkEntities();

    this.gameState.removeKilledEntities();
    this.gameState.updateBackgroundAnims();
  }

  /**
   * Adds the 2.5D world to the scene as a Game Object; Game Objects added after it draw on top. A scene
   * has one, which is destroyed with everything else in it on shutdown, so call this from create().
   */
  createWorldImage(): TpfWorldImage {
    return this.scene.add.existing(this._newWorldImage());
  }

  getWorldImage(): TpfWorldImage | null {
    return this.worldImage;
  }

  /** @deprecated Use createWorldImage(). The world is an Image now, not an Extern. */
  createExtern(): TpfWorldImage {
    return this.createWorldImage();
  }

  /** @deprecated Use getWorldImage(). */
  getExtern(): TpfWorldImage | null {
    return this.worldImage;
  }

  _newWorldImage(): TpfWorldImage {
    this.enable();
    this.worldImage?.destroy();
    const image = new TpfWorldImage(this.scene, this);
    image.once(Phaser.GameObjects.Events.DESTROY, () => {
      if (this.worldImage === image) this.worldImage = null;
    });
    this.worldImage = image;
    return image;
  }

  /**
   * Enables Phaser Filters on the world Image and returns its `internal`/`external` filter
   * lists. Lets callers post-process the rendered 2.5D world the idiomatic Phaser 4 way, e.g.
   * `scene.tpf.enableWorldFilters()?.internal.addColorMatrix().grayscale()`. The lists also
   * accept custom `Phaser.Filters.Controller` subclasses for bespoke shaders. Returns null if
   * the Image has not been created yet (call after createWorldImage).
   */
  enableWorldFilters(): Phaser.Types.GameObjects.FiltersInternalExternal | null {
    if (!this.worldImage) return null;
    // By default a filter runs at the Image's own size, which is the world's internal resolution. Run
    // it at the canvas's instead, so an effect looks the same whatever resolution the world is at.
    this.worldImage.enableFilters().setFiltersFocusContext(true);
    return this.worldImage.filters;
  }

  /**
   * Draws the world into whatever Phaser drawing context is in use. Called by the world Image, which
   * binds and clears its own.
   */
  renderWorld(): void {
    if (!this.gameState || !this.renderer || !this.camera) return;
    if (!this.renderer.whiteTexture) {
      this.renderer.whiteTexture = this._getTextureWrapper('__WHITE');
    }

    this.renderer.prepare();

    const ctx = this.gameState.context;
    ctx.tick = Math.min((this.game.loop.delta || 16) / 1000, this.maxTick);

    this.renderAdapter.renderFrame({
      renderer: this.renderer,
      gameState: this.gameState,
      camera: this.camera,
    });

    // All GL state goes through Phaser's tracker, so it needs no restoring by hand, except for what
    // Phaser's 2D pipeline never sets: the depth test, and the depth mask a material may have changed.
    this.renderer.restoreDefaultState();
    this.renderer.phaserRenderer.glWrapper.updateDepthTest({ depthTest: false });
    this.renderer.depthTest = false;
  }

  /**
   * Draws the world straight to the canvas, for a scene that doesn't put a world Image on its display
   * list. Call it from the scene's `render` event.
   */
  draw(): void {
    const renderer = this.getRenderer();
    if (!renderer) return;
    const image = this.worldImage ?? this._newWorldImage();
    const { width, height } = this.getView().canvas;
    // A camera of its own: the scene's may be hidden, and would apply its zoom and effects.
    if (!this._drawCamera) {
      this._drawCamera = new Phaser.Cameras.Scene2D.Camera(0, 0, width, height).setScene(this.scene, false);
    }
    this._drawCamera.setSize(width, height);
    this._drawCamera.preRender();
    renderer.phaserRenderer.render(this.scene, [image], this._drawCamera);
  }

  getCamera(): PerspectiveCamera | null {
    return this.camera;
  }

  getRenderer(): Renderer | null {
    this.enable();
    return this.renderer;
  }

  getGameState(): GameState | null {
    return this.gameState;
  }

  setEntityDisplayAdapter(adapter: TPFEntityDisplayAdapter): void {
    this.entityDisplayAdapter.shutdown();
    this.entityDisplayAdapter = adapter;
    if (this._gameContext) {
      this._gameContext.displayAdapter = adapter;
    }
  }

  getInputController(): TwoPointFiveInputController | null {
    this.enable();
    return this.inputController;
  }

  getSoundController(): TwoPointFiveSoundController | null {
    this.enable();
    return this.soundController;
  }

  getTimeController(): TwoPointFiveTimeController | null {
    this.enable();
    return this.timeController;
  }

  /**
   * Wraps a loaded Phaser texture for entity sprites and clamps it at its edges. Phaser gives
   * power-of-two textures REPEAT wrapping, so a sprite's edge texels could sample the opposite side of
   * its sheet and draw slivers along the sprite, worst on moving or bobbing ones. Clamping is safe for
   * textures Phaser also draws: its TileSprite wraps inside its frame in the shader, not through REPEAT.
   */
  loadImage(phaserTexture: PhaserTextureInput): ImageInfo | null {
    if (!this.getRenderer()) return null;
    const img = this._resolveSourceImage(phaserTexture);
    const glTexture = this._getTextureWrapper(phaserTexture);
    if (!img || !glTexture) return null;
    const texture = typeof phaserTexture === 'string' ? this.scene.textures.get(phaserTexture) : phaserTexture;
    if (texture instanceof Phaser.Textures.Texture) {
      const clamp = Phaser.Textures.WrapMode.CLAMP_TO_EDGE;
      texture.setWrap(clamp, clamp);
    }
    return {
      texture: glTexture,
      width: img.width,
      height: img.height,
    };
  }

  setFog(color: number, near: number, far: number): void {
    if (this.renderer) this.renderer.setFog(color, near, far);
  }

  /**
   * Registers a composable entity/quad material (GLSL uniforms + fragment body) with the
   * TPFQuadBatch render node. Apply it per entity via entity.setMaterial(key, uniforms).
   * The engine's fog is composed after the material body automatically.
   */
  registerMaterial(key: string, config: import('./renderer/tpf-quad-batch.ts').TPFMaterialConfig): void {
    this.getRenderer()?.registerMaterial(key, config);
  }

  shutdown(): void {
    // viewchange listeners typically capture Game Objects this shutdown destroys; keeping them
    // would leave stale references and would double up when a restarted scene subscribes again.
    this.events.removeAllListeners();
    this.renderAdapter.shutdown();
    this.entityDisplayAdapter.shutdown();
    this.inputController?.destroy();
    this.inputController = null;
    this.soundController?.clear();
    this.soundController = null;
    this.timeController?.unbind();
    this.timeController = null;
    // Destroys the Image even when draw() made it, which left it off the display list.
    this.worldImage?.destroy();
    this.worldImage = null;
    this._drawCamera?.destroy();
    this._drawCamera = null;
    this.scene.sys.events.off('preupdate', this._onScenePreUpdate, this);
    this.scene.sys.events.off('postupdate', this._onScenePostUpdate, this);
    this.scene.scale.off('resize', this._onResize, this);
  }

  destroy(): void {
    this.shutdown();
    this.events.removeAllListeners();
    this.renderer = null;
    this.camera = null;
    this.gameState = null;
  }
}

export { TwoPointFivePlugin, TwoPointFiveScenePlugin };
