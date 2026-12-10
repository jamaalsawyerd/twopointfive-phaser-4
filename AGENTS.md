# AGENTS.md

## Repository overview

This repository contains a Phaser 4 demo/game plus a reusable 2.5D engine/plugin called TwoPointFive. The core engine lives in `src/twopointfive/`, while the Phaser game/demo glue lives in `src/phaser-game.ts` and `src/game/`.

There is also an older ImpactJS demo/port in `impact-version/`, served separately from `impact-index.html`.

## Essential commands

Use the Node version in `.nvmrc` (`24.11.1`).

```bash
npm install
npm run build
npm start
npm run lint
npm run lint:fix
npm run format
npm run format:check
```

Notes:
- `npm run build` executes `node build.js` and writes the bundled demo to `dist/game.js`.
- `npm start` runs `dev-server.js --live --typecheck` under `node --watch` on port `8080`. esbuild's watch mode rebuilds `dist/game.js` whenever a bundled file changes and open Phaser demo tabs reload; `index.html` and `media/` changes reload them too. A failed build keeps the last good bundle and logs the error in the terminal and the tab's console.
- `--typecheck` runs `tsc --watch` in the same terminal, since esbuild only strips types. `node --watch` restarts the server when `dev-server.js` or `build.js` change, and open tabs reload once it is back. Plain `node dev-server.js` is still a static server with no build.
- `npm run lint` only targets `src/`.
- `npm run format` runs ESLint fixers on `src/` and Prettier on `src/**/*.ts`.

## Project structure

- `src/twopointfive/` — engine/plugin code: renderer, cameras, world maps, collision, entity base class, sprite-sheet animation, timer, utilities, and public exports. The engine imports nothing from `src/game/`.
- `src/game/` — Phaser demo game objects and gameplay entities, including the HUD minimap (`src/game/tpf/hud-minimap.ts`) and 8-direction billboards (`src/game/tpf/directional-sprite.ts`).
- `src/phaser-game.ts` — Phaser scene bootstrap, asset loading, plugin setup, HUD, input, and spawn logic.
- `media/` — shared assets used by the demo.
- `impact-version/` — original ImpactJS demo, engine copy, and Weltmeister editor files.
- `index.html` — Phaser demo entry point.
- `impact-index.html` — Impact demo entry point.
- `weltmeister.html` — Weltmeister editor entry point.
- `dev-server.js` — local static server plus Weltmeister browse/glob/save API replacements, live reload (`--live`), and type checking (`--typecheck`).
- `build.js` — esbuild bundle script; exports `buildOptions`, which the dev server's live mode reuses.

## Architecture and control flow

### Phaser path

1. `src/phaser-game.ts` registers `TwoPointFivePlugin` as a global Phaser plugin.
2. The scene uses `scene.tpf` (scene plugin) to create the engine renderer, camera, and game state. The scene plugin is opt-in: every scene gets one, but it stays idle (no renderer, no pointer-lock click handler, no `postupdate` entity pass, no claim on the global `TPFTimer` clock) until `enable()` runs. `getRenderer()`, `createExtern()`, `loadLevel()`, `setTileset()`, `loadImage()`, `registerMaterial()`, `draw()` and the controller getters call it; `update()`, `getGameState()`, `getCamera()`, `setView()` and `setFog()` don't, so a scene driving the engine only through those must call `enable()` itself. Once enabled, `_startRun()` sets the per-run state up again on every restart. `MainScene.create()` enables it through its first call, `getRenderer()`. This is what lets an overlay scene (menu, pause) run without taking over the game scene's input and timers.
3. `MainScene.preload()` loads textures, audio, JSON level data, and web fonts.
4. `MainScene.create()` wires tilesets, light-map pixels, entity classes, HUD objects, pointer lock, and the `Extern` object that draws the 2.5D world inside the Phaser scene. The HUD (weapon image, icons, text, minimap) is entirely native Phaser GameObjects — there is no engine-side HUD/ortho pass.
5. `MainScene.update()` hands mouse input to the player and runs the spawn timers. Entity simulation runs after it, in the plugin's own listener on the scene's `postupdate` event, which calls `tpf.update(delta)`. The step entities see (`context.tick`) is the delta capped at `tpf.maxTick` (0.05 s, like Impact's `Timer.maxStep`), so below 20 fps the game slows down rather than letting fast movers skip through walls. The plugin adds each step to `TwoPointFiveTimeController.time` before the entity pass, and that sum is the `TPFTimer` clock (so `Animation` too), not `scene.time.now`: Phaser's scene clock jumps ahead by the paused time when a scene resumes, which expired every timer at once. Engine timers therefore stop while the scene is paused or hidden and restart from 0 on `scene.restart()`; anything meant to run during a pause must use Phaser's clock (`this.time`, tweens). The demo's spawn countdowns in `checkSpawn()` are plain numbers, not `TPFTimer`s, and are stepped by the same capped delta. The weapon's cooldown and flash timers are only read from `EntityPlayer.update()`, inside the entity pass.
6. `GameState.loadLevel()` builds maps, collision, lighting, culled sectors, and entities from Impact-style level JSON.
7. Entities update themselves through the shared `EntityContext` and render through the engine renderer.

### Engine path

- `src/twopointfive/entity.ts` is the base physics/rendering entity. It handles velocity, gravity, collision trace, animation updates, and light/sector updates. `zPhysics = false` skips the vertical part (gravity, `pos.z` integration and the `pos.z >= 0` floor clamp) for entities that set their own height. Billboards lie parallel to the view plane (`rotateToView`, default) or, with that off and `rotateToCamera` on, face the camera's position. A non-zero `zIndex` defers the entity's draw until after the rest of the visible sectors (`CulledSectors.draw`), sorted by `zIndex`. `setMaterial(key, uniforms)` / `clearMaterial()` select a custom shader (material) for the entity's billboard.
- `src/twopointfive/game.ts` owns the level, entity registry, collision map, light map, and pairwise entity collision checks. `checkEntities()` stops checking an entity as soon as a `check()` kills it, as Impact did, so a grenade that touches two blobs in one frame explodes once. Lookups skip killed entities: `getEntityByName(name)` (the `name` setting), `getEntitiesByType(Class)` (subclasses included). `spawnEntityByType(typeName, x, y, settings)` spawns through the class or factory registered under that name, as level data does. The plugin's `update()` ends the entity pass with `removeKilledEntities()`, which also drops them from `namedEntities`.
- `src/twopointfive/collision-map.ts` is the tile collision grid (`1` = solid). `trace()` moves a box and slides along whatever it hits, for entity movement. `raycast()` walks a ray one tile at a time (a grid DDA) and returns the first solid tile, its distance, and the face the ray entered through, named like `WallMap`'s faces (`top`/`bottom`/`left`/`right`); `lineOfSight()` is built on it. The tile holding the start point is not tested, and a ray through the exact corner between two diagonal walls is blocked. `getTile(x, y)` / `setTile(x, y, tile)` read and write the grid by world position in pixels (Impact's `Map.getTile`/`setTile`; `0` and ignored outside the map), for doors and anything else that changes collision at runtime. All three queries read the grid live, so a change applies to the next one, but the HUD minimap reads the walls once at creation and won't show it. `staticNoCollision` implements the queries as never-hit, `getTile()` as `0` and `setTile()` as a no-op.
- `src/twopointfive/world/map.ts` and `wall-map.ts` build tile meshes from level layers. Animated tiles come from `scene.tpf.backgroundAnims[tilesetName][tileIndex]` (an `Animation`, keyed by the 0-based tile index, i.e. the layer value minus 1), filled before `loadLevel()`; `GameState.updateBackgroundAnims()` advances them once per frame, after the entity pass in the plugin's `update()`.
- `src/twopointfive/world/light-map.ts` converts light-layer data plus image pixels into per-tile colors.
- `src/twopointfive/renderer/renderer.ts` is the batching facade: camera/fog state, texture binding, draw stats, and quad/mesh submission. All GL resources live behind Phaser wrappers.
- `src/twopointfive/renderer/tpf-quad-batch.ts` is the `TPFQuadBatch` RenderNode (registered with Phaser's RenderNodeManager at runtime). It owns the shader programs, the composable material registry, the vertex layout (`pos vec3, uv vec2, color vec4`), and per-(material × fog) program+VAO suites. The fog GLSL is a snippet composed after each material's fragment body, so custom materials keep fog automatically.
- `src/twopointfive/two-point-five-plugin.ts` bridges Phaser with the engine and exposes `scene.tpf` (including `registerMaterial(key, config)` and `setView`/`getView`).
- `src/twopointfive/view.ts` resolves a `TPFViewConfig` (what the user asked for) into a `TPFResolvedView` (canvas size, the world's rectangle within it, internal render resolution, effective vertical/horizontal FOV). Pure functions, no Phaser or GL — projection changes belong here, not in `renderToGL`. The plugin holds the normalized `TPFViewState` and calls `_applyView()` to push results to the renderer and camera, emitting `viewchange` when the result actually differs.
- `src/twopointfive/input-controller.ts` maps the keyboard actions and captures the mouse: a click on the canvas requests pointer lock (raw `unadjustedMovement` where supported) only if the canvas doesn't already hold it, and the first mouse movement after the lock engages is dropped. Requesting again on every click made the browser fire another `pointerlockchange`, so each shot threw away a little aim.
- `src/twopointfive/render-adapter.ts` is a seam for the world render path (`LegacyWebGLRenderAdapter` is the only implementation).
- `src/twopointfive/entity-display-adapter.ts` is a seam for entity rendering. The only implementation is `LegacyEntityDisplayAdapter` (a no-op): entities draw themselves as WebGL billboard quads inside the Extern pass, so they depth-test against walls and pick up fog and lighting. For per-entity custom shaders use `entity.setMaterial` (stays in the depth-tested pass). A `ProjectedSpriteEntityDisplayAdapter` (Phaser `Image` sprites) was tried but retired — see the Phaser 4 rendering constraints below.

### Phaser renderer integration (how the engine uses Phaser 4's WebGL layer)

The engine contains no raw GL resource management; everything routes through Phaser 4's renderer infrastructure, so state tracking, context-loss recovery, and shader registration are shared with Phaser itself:

- **Textures** come from Phaser's `TextureManager` (`TextureSource.glTexture`, a `WebGLTextureWrapper`). The seam-expanded tileset canvas is registered as a `__tpf_seams_<name>` canvas texture and reused across scene restarts. Phaser uploads textures with `UNPACK_FLIP_Y_WEBGL` enabled, so engine UV math mirrors V (see `Tile.setTile` and `Quad`'s default UV). They are also uploaded with premultiplied alpha (`pma`), while the engine blends straight alpha (`SRC_ALPHA, ONE_MINUS_SRC_ALPHA`), so the quad fragment shader un-premultiplies each texel (`if (tex.a > 0.0) tex.rgb /= tex.a;`) before the alpha discard; `tex` in a material's `fragmentBody` is straight alpha. Without it translucent texels were scaled by alpha twice, giving dark fringes on sprite edges and faint, dark translucent art. The world render target (off-screen path) is not premultiplied, but its alpha stays near 1, and dividing by it then blending over the black canvas gives the target's colour, so the blit shares the shader.
- **Wrapping.** Phaser gives power-of-two textures `REPEAT` wrapping, so a sprite's edge texels could sample the opposite side of its sheet: slivers along sprite edges, worst on moving or bobbing ones. `scene.tpf.loadImage()` therefore sets `CLAMP_TO_EDGE` on every texture it wraps (`Texture.setWrap`; the mode is stored on the wrapper, so it survives context loss). That is safe for textures Phaser also draws, since Phaser 4's TileSprite wraps inside its frame in the shader (`TexCoordFrameWrap`) and doesn't need `REPEAT`. Textures used only by Phaser GameObjects (the HUD) are not touched; call `setWrap` on those yourself if one shows edge slivers.
- **Programs** are `WebGLProgramWrapper`s from `renderer.createProgram`; uniforms go through `setUniform` + `bind()` (queued, diff-checked).
- **Buffers/attributes** use `WebGLVertexBufferLayoutWrapper` + `WebGLVAOWrapper`; the CPU-side batch buffer is a view over the layout wrapper's ArrayBuffer.
- **Create and delete wrappers through the renderer** (`createVAO`, `deleteFramebuffer`, …), never with `new` or the wrapper's own `destroy()`. The renderer keeps a list of each kind and rebuilds everything on them after a context loss: a wrapper built with `new` isn't on the list and stays dead (a VAO made that way once lost the whole world view), and one destroyed behind the renderer's back is still on it and throws, which stops the recovery. Phaser has no `deleteVAO()`; `TPFQuadBatch._deleteSuite()` takes the VAO off the list itself.
- **GL state** (blend, depth test, scissor, viewport, clear color, texture units) goes through `glWrapper.update*` / `glTextureUnits.bind`, so Phaser's tracker always knows the truth. Nothing is saved/restored by hand: Phaser wraps every Extern render in `YieldContext`/`RebindContext`, which re-establishes bindings afterward. Depth test is explicitly left disabled at the end of the pass because Phaser's 2D pipeline never sets it.
- Still raw by necessity: `gl.clear`/`gl.drawArrays` (actions, not state) and the filter depth-renderbuffer attach in the plugin (Phaser allocates filter framebuffers color-only).

## Phaser 4 rendering constraints (important — verified against phaser@4.2.1)

Before proposing any "move the renderer to Phaser-native" work, know these hard facts about Phaser 4:

- **No 3D `Mesh`/`Plane` GameObject.** Phaser 4 removed both (see `node_modules/phaser/changelog/v4/4.0/MIGRATION-GUIDE.md`: *"`Mesh` and `Plane` have been removed… proper 3D support is planned for the future."*). Only `Mesh2D` exists (added in 4.2.0), and it is a 2D deformation primitive — the successor to v3 `Mesh` in name only. **There is nothing to port the 2.5D world geometry onto.** Do not plan a "world → Phaser Mesh2D" migration; it is not possible in 4.x. Four independent blockers, each against what `TPFQuadBatch` needs:
  - **No z.** Vertices are `[x, y, u, v]` with a step of 4 (`gameobjects/mesh2d/Mesh2D.js`). The engine layout is `pos vec3, uv vec2, color vec4`.
  - **No projection.** `SubmitterMeshToQuad` transforms vertices via `transformerNode.transformVertex` → `TransformMatrix.transformPoint`, a 2×3 CPU affine matrix. The quad vertex shader is `gl_Position = uProjectionMatrix * vec4(inPosition, 1.0, 1.0)` (`renderer/webgl/shaders/src/ShaderQuad.vert`) — z and w are hardcoded literals, so there is no perspective divide.
  - **No per-vertex color.** Tint is constant per GameObject; `SubmitterMeshToQuad._submitQuad` emits it as `tint, tint, tint, tint` to all four corners. The 4.2.0 changelog states it directly: *"Mesh2D and Tile objects support constant tint via `tint2`."* The light map needs per-vertex `vec4`.
  - **No depth test.** Mesh2D batches into the ordinary quad `BatchHandler`; the renderer default is `depthTest: false` (`renderer/webgl/parameters/WebGLGlobalParametersFactory.js`). Ordering is painter's algorithm — see the next bullet.

  Fog is a fifth problem: the engine composes a per-fragment GLSL snippet using view depth, and Mesh2D exposes no fragment hook. With no depth buffer, a filter-based substitute can only work in screen space.

  **The CPU-projection workaround is a trap.** You *can* project vertices to screen space yourself with `PerspectiveCamera` and feed the resulting 2D x/y to Mesh2D — the geometry lands in the right place, which makes this look viable. It is not. With `w` pinned to `1.0`, UVs interpolate linearly in *screen* space, i.e. affine texture mapping (PS1-style warping) — worst exactly where this engine lives, on large floor/ceiling quads at grazing angles, and only fixable by heavy subdivision that costs back whatever batching gained. On top of that you would hand-roll per-frame triangle z-sorting (still wrong for interpenetrating geometry), rehome the light map into per-value GameObjects or baked textures, and move vertex transforms from GPU to main thread. Strictly worse than the current renderer on every axis.

  **Where Mesh2D does fit: the HUD.** It is already pure Phaser GameObjects with no depth or fog requirement, so none of the blockers apply. E.g. `src/game/tpf/hud-blood.ts` is a flat `Image` that could become a warped non-rectangular splat, batching with the other HUD sprites. Additive polish, not a rendering change.
- **GameObjects do not use the WebGL depth buffer.** `setDepth()` is purely a display-list sort key (painter's algorithm), not GPU depth testing. Two consequences:
  - True per-pixel occlusion only happens inside the custom WebGL pass (the `Extern`). The custom renderer here is the *sanctioned* Phaser 4 way to do 3D, not legacy debt.
  - Entities therefore render as WebGL billboard quads inside the Extern pass (`LegacyEntityDisplayAdapter`), where they depth-test against walls. An earlier attempt rendered entities as Phaser `Image` sprites (`ProjectedSpriteEntityDisplayAdapter`), but those **cannot be occluded by walls** — Phaser composites them over the whole world Extern — so that adapter was removed. Do not reintroduce Phaser-GameObject-based entity rendering expecting wall occlusion; it cannot work until Phaser ships real 3D.
- **The v3 `Pipeline` system is gone** (no `setPipeline`). Custom shaders use RenderNodes, `Phaser.GameObjects.Shader`, or **Filters** (`setUniform`-based).

### Extension point: entity materials (per-entity custom shaders)

The sanctioned way to give an entity a custom shader while keeping wall occlusion and fog:

- Register a material once: `scene.tpf.registerMaterial(key, { fragmentUniforms, fragmentBody, uniforms })`. The body runs after `gl_FragColor = tex * vColor;` and may modify `gl_FragColor`; the fog snippet is composed after it automatically.
- Render-state options in the same config: `alphaDiscard: false` keeps nearly transparent texels (the base shader drops them below alpha 0.8); `blend: 'additive'` adds the colour (scaled by alpha) instead of alpha blending, for glows; `depthTest: false` draws over walls in front (and so writes no depth); `depthWrite: false` still depth-tests but writes no depth, so translucent quads don't hide what is drawn after them. `Renderer.setMaterial()` applies them through `_applyMaterialState()`. Blend and depth test go through Phaser's state tracker; the depth mask is raw `gl.depthMask` because the tracker has no entry for it, so `Renderer.clear()` turns depth writes back on before a depth clear and `restoreDefaultState()` resets blend and depth mask at the end of the world pass. Combine with the entity's `zIndex` so translucent and additive sprites draw after the opaque ones.
- Apply per entity: `entity.setMaterial(key, perEntityUniforms?)`, remove with `entity.clearMaterial()`.
- Entities sharing a material key (with no per-entity uniforms) batch into one draw call; per-entity uniforms force a flush per entity.
- Worked example in `src/phaser-game.ts`: **G** toggles `demo-pulse`, demonstrating animated uniforms (a shared `uniforms` object whose `time` is mutated in `update()`; the node re-applies material uniforms on each activation) and persistence (while on, `update()` sweeps newly spawned entities into the material).

### Extension point: world Filters

`Components.Filters` is mixed into the base `GameObject`, so the world `Extern` supports Phaser's Filters system. The plugin exposes this as the idiomatic customization surface:

- `scene.tpf.enableWorldFilters()` enables filters on the world Extern and returns its `internal`/`external` filter lists, e.g. `scene.tpf.enableWorldFilters()?.internal.addColorMatrix().grayscale()`. Built-in filters and custom `Phaser.Filters.Controller` subclasses both work; they affect only the world, not the HUD.
- This relies on `TpfExtern.render` binding `drawingContext.framebuffer` (per Phaser's own Extern docs) so the world renders into the filterable target. `TpfExtern.render` must keep the Phaser 4 signature `(renderer, drawingContext, calcMatrix, displayList, displayListIndex)`.
- Worked example of a **custom GLSL** world filter: `src/game/filters/wavy-filter.ts` (animated sine-wave UV displacement, like heat haze/underwater). It shows the two halves of a Phaser 4 filter — a `BaseFilterShader` RenderNode (GLSL + `programManager.setUniform`) and a `Filters.Controller` subclass — linked by a node name and registered via the game config's `render.renderNodes` map (the runtime treats each map value as the node constructor, so the `RenderNodesConfig` type is cast away). `MainScene` toggles it with the **F** key.

## Data and level format

Observed level data is Impact/Weltmeister-shaped JSON:
- `layer[]` entries with `name` values such as `floor`, `ceiling`, `walls`, `collision`, and `light`
- `tilesize`
- `data` as a 2D number array
- `tilesetName`
- `entities[]` with `type`, `x`, `y`, and `settings`

`MainScene` loads `media/levels/base1.json` and expects the same structure when loading other levels.

### View, aspect ratio, and internal resolution

- The canvas drawing buffer is the game config's `width`/`height`: Phaser 4's `ScaleManager` sets `canvas.width = baseSize.width`, and `zoom` only affects CSS. So those numbers *are* the internal render resolution and their ratio is the aspect.
- The demo runs `Scale.EXPAND`: one axis stays at the config size (720 tall in a window wider than 16:9, 1280 wide in a narrower one) and the other grows to the parent, so the aspect follows the window while fill cost stays bounded. `index.html` gives `#game` real dimensions (`position: fixed; inset: 0`) because EXPAND/RESIZE derive the canvas from the parent's bounding box — a bare div in a centring flex container collapses or feeds back against its own canvas.
- Two non-obvious ScaleManager behaviours, both verified against 4.2.1: under EXPAND/RESIZE `game.scale.resize()` is overwritten by the next `updateScale` (resize the parent instead), and `refresh()` uses the parent size sampled at the end of the *previous* refresh (call `getParentBounds()` first when driving a resize by hand). No mode applies `devicePixelRatio`; that needs `Scale.NONE` plus a manual `resize(css * dpr)`.
- HUD layout lives in `MainScene.layoutHud(view)` and runs from `viewchange`, so resizes and `setView` calls share one path. The plugin clears `viewchange` listeners on scene shutdown (they capture Game Objects the shutdown destroys), so subscribe from `create()`.
- `view.aspect` set makes `view.world` a centred sub-rectangle of the canvas (pillar/letterbox); the bars are simply canvas the world never touches, so they show Phaser's `backgroundColor`. `view.internal` is the resolution the world renders at, which `resolution`/`scale` decouple from `view.world`. The three size fields are not interchangeable — read the one that matches your intent, and `view.offscreen` says whether internal differs from world.
- **Off-screen path** (`view.offscreen`): the world renders into a plugin-owned colour+depth framebuffer (`_ensureWorldTarget`), then `_blitWorldTarget` draws it as one full-screen quad onto the world rect. The blit uses identity view/projection matrices, so the quad's NDC coordinates land exactly on the GL viewport — which is already the world rect, so no extra transform is needed. Its UVs are unflipped (`setUV(0, 0, 1, 1)`) because a render target is written bottom-up by GL, unlike Phaser's `UNPACK_FLIP_Y` image uploads.
- The blit material sets `alphaDiscard: false`. The base fragment shader discards texels below alpha 0.8 to stop billboard cutouts writing depth; for a full-screen copy that would punch holes, so materials can opt out.
- While off-screen, `TpfExtern` skips `_attachFilterDepthBuffer`: the world's own target carries depth, and the filter framebuffer only ever receives the flat blit.
- Changing resolution or filter reallocates the target; clearing the setting frees it. Both resources are Phaser wrappers, so context loss is handled by the same machinery as every other engine texture.
- **Anchor HUD elements to `view.world`, not the canvas.** `world.x`/`world.y` are non-zero whenever an aspect is set. `TPFRect` is y-down from the top-left to match Phaser coordinates; the y-flip into GL's y-up viewport/scissor happens in `_renderWorld`.
- `gl.clear` is bounded by the **scissor box, not the viewport**, so the world pass scissors to the world rect before clearing — without it the depth/colour clear wipes the bars. The scissor is enabled only when the rect does not cover the target, and is restored to disabled at the end of the pass alongside depth test.
- Weapon subclasses that change `offset` or tile size after `super()` must call `updateHudAnchor()` rather than recomputing `pos` by hand; the arithmetic includes the `hudX`/`hudY` view origin and skipping it mis-places the weapon when the view is inset.
- Horizontal FOV is `2·atan(tan(fovV/2)·aspect)`, not `fov * aspect`. The old approximation over-estimated above aspect 1.0 (harmless over-draw) but under-estimated below it, culling sectors that were still on screen. Sector culling reads it via `context.horizontalFov()`.
- `_renderWorld()` holds the shared world render body; `renderToGL()` (the Extern path) and `draw()` (the standalone path) both call it, so changes land in both. `renderToGL` takes the `DrawingContext` size because a filter that requests padding renders into a larger context.

## HUD minimap

`HudMinimap` (`src/game/tpf/hud-minimap.ts`) is the circular minimap in the top-right corner of the world view. It turns with the camera so the way the player faces is always up. `MainScene` creates it after `loadLevel()`, because it reads the level's walls once, and positions it from `layoutHud()` like the rest of the HUD.

- **Structure.** A Container holds, in draw order: the background, the wall-line map, the fog shade, the view cone, pooled marker `Image`s, and the player arrow. An internal `Mask` filter with a disc texture clips it to a circle; masks are filters in Phaser 4, so this needs no stencil buffer (the game disables stencil). A second, unclipped Container holds the ring, the compass N and the rim pips.
- **`setSize` is load-bearing.** Phaser sizes a Container's filter framebuffer from its width and height; with none set it focuses the filter on the whole camera, and the disc mask stretches across the screen.
- **Scale by resizing, not `setScale`.** The filter framebuffer is allocated at the Container's unscaled size, so scaling the Container would stretch a small render and blur it. Instead, `setViewRect(rect, scale, horizontalFovDeg)` redraws every canvas texture at on-screen size when the scale changes; a plain move only repositions.
- **It follows the camera, not the player entity:** position from `camera.position[0]`/`[2]`, yaw from `camera.rotation[1]`, the smoothed yaw the 3D view renders with. Rotating the map image by that yaw turns the player's forward vector, `(-sin yaw, -cos yaw)`, to straight up. The wall map is one quad; per frame only its origin and rotation change.
- **It updates on the scene's `PRE_RENDER` event**, which fires after the plugin's `postupdate` entity pass, so it never trails the 3D view by a frame. Phaser does not remove `PRE_RENDER` listeners on shutdown, so the minimap unsubscribes itself on `SHUTDOWN`. Any other per-frame listener on `scene.events` needs the same, or a restart leaves the old one running against destroyed objects.
- **Layers** (`map`, `player`, `enemies`, `pickups`) toggle independently. A `classify(entity)` callback supplied by `MainScene` returns each entity's marker style (`layer`, `icon` or `shape`, `color`, `remember`), so the class imports no game entities.
- **Fog of war.** An entity is in sight when it is within `visibleRange` (the level's fog far distance), inside the horizontal FOV widened by its own half-width, and `lineOfSight()` reaches its centre. Enemies show only while in sight; styles with `remember: true` (the pickups) stay on the map once seen, dimmed, until collected. The map outside the view cone is darkened by a shade texture with a cone-shaped hole, which is static because the cone always points up.
- **Automap.** Whenever the camera moves or turns, a fan of `raycast()`s across the FOV (0.5° apart, out to `visibleRange`) records every wall face it hits. With the automap on only recorded faces are drawn, added to the map canvas as they are found. Sightings and walls are recorded even while fog or the automap is off, or the minimap is hidden, so switching either on shows real history.
- **Defaults.** The class defaults to everything visible with fog and the automap off; the demo passes `fogOfWar: true` and `automap: true`.
- **Canvas textures, not DynamicTextures.** Phaser re-uploads canvas textures after WebGL context loss, while DynamicTexture contents are lost. Every `CanvasTexture.refresh()` resets filtering to the game's default, nearest (the game runs `antialias: false`), so the minimap sets `LINEAR` again after each upload; otherwise the rotating map shimmers. Pickup icons are separate copies, because the 3D billboards sample the original textures and must stay nearest-filtered.
- Texture keys (`__minimap_*`) are shared and outlive scene restarts, so only one minimap can exist at a time.

## Directional sprites

`DirectionalSprite` (`src/game/tpf/directional-sprite.ts`) gives an entity's billboard up to 8 directions, Doom-style: it shows the sheet row for the side the camera sees. `EntityEnemyBlobDirectional` and `EntityEnemyBlobSpawnerDirectional` (`src/game/tpf/enemy-blob.ts`) use it with `media/blob-directions.png` and `media/blob-spawn-directions.png`, and `EntityGrenadeDirectional` (`src/game/tpf/grenade-launcher.ts`) with `media/grenade-directions.png`.

- **Sheet layout.** Each row holds one direction and repeats the same frame layout. A `DirectionRows` map names the row for each direction: `front`, `frontRight`, `right`, `backRight`, `back`, `backLeft`, `left`, `frontLeft`, as the viewer sees the entity (`right` is its right-facing profile). Directions can be left out and the nearest declared one shows, so a 4-direction sheet declares just `front`, `right`, `back` and `left`. A map naming a row the sheet doesn't have leaves the animations alone and warns, once per message.
- **`DEFAULT_DIRECTION_ROWS`** is the layout of all three sheets: front first, then turning to the viewer's right. Row 0 of each is the original one-angle art (`blob.png`, `blob-spawn.png`, `grenade.png`) and the other rows were rendered from a model fitted to it. The blob sheets are near-symmetric, so their rows 5–7 mirror rows 3–1 (each frame flipped in place), and both measure the front from the same face angle, so a spawner's last frame and its blob's first frame agree. The grenade's seam pattern isn't symmetric, so every row is rendered, each the ball turned a further 45°. Each entity's `directionRows` field holds its layout; a sheet laid out differently passes its own as a `directionRows` setting beside its image (`blobDirectionsImage` and `blobSpawnDirectionsImage` in `spawnBlob()`, `grenadeDirectionsImage` in the grenade factory in `create()`).
- **Animations** are declared with one row's frame numbers (the blob's crawl uses 0–5, the spawner's animations 0–21). `Tile` reads frames row by row, so row *r* starts at frame `r × framesPerRow`. `Tile` pulls a sprite frame's UVs in by 1/16 of a texel on every side (images without seam expansion only), so nearest sampling at a frame's edge can't round into the next frame or row and draw a hairline of it.
- **Picking the row** uses the entity's heading against the camera's *position*, not its yaw, so an entity at the edge of the screen shows the angle it is actually seen from. It switches only once the view is 5° past the halfway point between two directions, so an entity on the boundary doesn't flicker.
- **Applying the row** swaps the current animation's frame list for that row's copy. The `Animation` and its timer stay the same, so the cycle neither restarts nor skips. It must run before `TPFEntity.updateQuad()` sets the tile, so each directional entity calls it from its `updateQuad()` override, which also covers paths that only call `updateQuad()` (like idle spawners). `TPFEntity.init()` sets the tile once before the entity has built its `DirectionalSprite`, so `init()` calls `updateQuad()` again at the end; without that, a new entity's first frame shows its front row.
- **The heading has to move.** `EntityEnemyBlob` re-aims at the player every frame and the camera sits at the player's centre, so it would only ever show row 0. `EntityEnemyBlobDirectional` overrides `steer()` to turn toward the player at `turnRate` (180°/s) instead. At the blob's 80 px/s, below about 140°/s its turning circle outgrows the player's 32 px box and a blob can circle without ever touching. New blobs start facing the player. Frozen blobs (P) keep their heading, so P and a walk round a blob is the quickest way to see all 8 rows.
- **The spawner doesn't move**, so `startSpawn()` points it at the player when its animation starts and it keeps that heading: walking round it mid-spawn shows its sides. `blobSettings()` hands the heading to the blob it spawns as an `angle` setting, and a blob given one keeps it instead of aiming at the player, so the row doesn't jump at the hand-over. Both hooks are no-ops on `EntityEnemyBlobSpawner`. While idle the spawner is a featureless drip, the same in every row.
- **The grenade faces backwards, and spins off walls.** Its glowing side is its rear, so it starts out facing back along its launch: a grenade flying away from the camera, which is how you mostly see one, shows row 0, the original art. After that only spin turns it, so a bounce doesn't flip it round. `handleMovementTrace()` adds spin when it glances off a wall: `spinPerSpeed` (0.04) radians per second for each px/s it was sliding along the wall, in the direction it would roll, capped at `maxSpin` (3 turns a second; much faster and the 8 rows strobe) and halving every `spinHalfLife` (0.35 s). A 45° hit at launch speed gives about one full turn before it stops; a head-on hit gives none. Floor bounces add none either: there the ball would roll forward, a rotation the rows can't show.
- **One-angle mode.** While `MainScene.directionalSprites` is false (the **B** key) every directional entity shows its `front` row and behaves like the class it extends: the blob steers like `EntityEnemyBlob`, and the grenade gets no spin from walls and drops any spin in progress, so switching back doesn't show a ball that turned while it looked still. `spawnBlob()` and the grenade factory always create the directional classes, so B switches every live blob, spawner and grenade at once rather than only new ones.

## Naming and style patterns

- TypeScript uses `strict: true` and ES module imports with the `~/*` path alias mapping to `src/*`.
- Files use `.ts` imports with explicit extensions.
- The codebase often prefers concrete classes with shared base types and record-based settings bags.
- `_`-prefixed fields are common for internal mutable scene/entity state.
- The ESLint config explicitly allows several patterns already used in the codebase: `_`-prefixed unused args, empty override hooks, dynamic `delete` in wall-sector code, and `||` defaults.
- `no-non-null-assertion`, `no-explicit-any`, and `no-unnecessary-condition` are warnings rather than hard errors.

## Testing and verification

There is no dedicated automated test suite in `package.json`. The normal verification loop is:
1. `npm run build`
2. `npm run lint`
3. `npm run format:check`
4. Launch with `npm start` and verify the demo in the browser

Demo controls, for checking changes by hand:
- **W**/**S** move, **A**/**D** strafe, **←**/**→** turn; click the canvas for mouse look, then click or press **Space** to fire.
- **G** entity material, **F** wavy world filter, **R** cycles the internal resolution.
- Minimap: **M** show/hide, **1**–**4** toggle the map, player, enemies and pickups layers, **[** / **]** zoom out and in, **V** fog of war, **X** automap.
- **P** switches enemies off and on: blobs freeze in place and do no damage, spawners stay idle, and no new ones spawn (pickups still do). The kills line shows `[enemies off]` while it is active.
- **B** switches the 8-direction sprites (blobs, spawners, grenades) back to their original one angle and behaviour: blobs go from turning to follow you back to snapping straight at you, and grenades stop spinning off walls. Every one switches at once; the kills line shows `[1-angle sprites]` while it is off.

The special keys are also listed on screen, in the bottom-left corner, from `CONTROLS_HELP` in `src/phaser-game.ts`. When you bind a new toggle, add it there too.

## Important gotchas

- `build.js` bundles `src/phaser-game.ts` to `dist/game.js`; `index.html` loads that bundle directly.
- `npm start` uses `dev-server.js` instead of a generic static server so Weltmeister can browse entity/level files and save `.js` levels.
- The live-reload script is injected into `index.html` as it is served (the file on disk has none) and never into `weltmeister.html`, where a reload would discard unsaved level edits; the Impact demo does not live-reload either. Pages opt in through `liveReloadPages` in `dev-server.js`.
- `src/phaser-game.ts` expects WebGL and Phaser's `Extern` path for rendering the 2.5D world.
- Level loading depends on named layers matching the engine's expected names; if a tileset is missing, the layer is skipped.
- The player, weapon, and enemy systems use callback-heavy settings objects to inject images, sounds, scene hooks, and factories at spawn time.
- Blobs and spawners read `MainScene.enemiesActive` (the P toggle) and, in their directional versions, `MainScene.directionalSprites` (the B toggle), through the `scene` setting that `spawnBlob()` injects; directional grenades read `directionalSprites` through the `scene` setting the grenade factory in `create()` adds. An entity spawned without that setting ignores the toggles; a directional one without it stays directional.
- Entities are billboards: `updateQuad()` is what turns them to face the camera, and for directional entities picks the sheet row. An entity that skips its update (like an idle spawner out of activation range) must still call `updateQuad()`, or it stops facing the camera and can show edge-on.
- A separate ImpactJS demo and Weltmeister editor exist under `impact-version/`; do not assume changes to the Phaser path automatically apply there.
- `src/twopointfive/world/map.ts` and `wall-map.ts` contain special handling for tile seams and wall-face removal; changes there can affect rendering artifacts immediately.

## Working guidance for agents

- Read the relevant source file before editing it; many classes rely on implicit settings injection from `MainScene`.
- Prefer following existing patterns in nearby files instead of introducing new abstractions.
- Be careful with constructor signatures: some entities are spawned through factories that accept either classes or plain factory functions. `spawnEntity()` tells them apart by `prototype`: anything with one (a class, or a `function` expression) is called with `new`; an arrow function or method is called plainly. Write factories as arrow functions, and don't pass a bound class (`Cls.bind(...)` has no prototype). An error thrown in an entity constructor now reaches the console as itself; the old try-`new`-then-call fallback turned it into "Class constructor cannot be invoked without 'new'".
- Verify both Phaser and engine-side implications when changing level loading, entity spawning, or rendering paths.
