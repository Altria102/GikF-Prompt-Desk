/**
 * Host half of the GikF prompt deck.
 *
 * A cordis Service: on construction it builds the deck over its own data
 * directory, serves the pane's skill list over HTTP, and registers that
 * directory as a DSH skill provider, so every skill folder under
 * <dataDir>/skills turns into a listable, loadable skill. 纯目录模型：数据
 * 目录是技能的唯一来源，没有出厂模板与播种；AI 或用户放文件即导入。
 * No global skills directory is read and nothing is copied into one.
 *
 * Config (optional, from the patch row):
 *   dataDir      default <home>/.dsh/altria-prompt-deck
 */
import { Service } from '@deepseek-ai/cordis'
import { DEFAULT_DATA_DIR, PROVIDER_NAME, createDeck, createProvider, messageOf } from './deck.js'
import { LIST_PATH, applyWebRoutes } from './routes.js'

const TAG = '[altria-prompt-deck] '

function configPath(config, key) {
  const value = config && typeof config === 'object' ? config[key] : undefined
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

export default class AltriaPromptDeck extends Service {
  static inject = []

  constructor(ctx, config) {
    super(ctx, 'altriaPromptDeck')

    this.dataDir = configPath(config, 'dataDir') || DEFAULT_DATA_DIR
    this.logger = typeof ctx.get === 'function' ? (ctx.get('logger') || console) : console

    /** The single door the rest of the plugin talks to. */
    this.deck = createDeck({
      dataDir: this.dataDir,
      logger: this.logger,
    })
    // Report the resolved root, not the raw config string.
    this.dataDir = this.deck.dataDir

    const register = () => {
      // Re-runs when the skills service appears or comes back, so a plugin
      // loaded ahead of it still ends up registered.
      if (typeof ctx.inject === 'function') {
        const dispose = ctx.inject(['skills'], (scope) => this.attach(scope))
        return () => {
          if (typeof dispose === 'function') {
            try {
              dispose()
            } catch {}
          }
        }
      }
      return this.attach(ctx)
    }

    if (typeof ctx.effect === 'function') {
      ctx.effect(register, 'altria-prompt-deck: skills provider')
    } else {
      register()
    }

    // The pane's list. Registered here rather than in `register` because it has
    // nothing to do with the skills service being up. Each route is wrapped in
    // its own effect inside applyWebRoutes, so nothing is returned here.
    if (typeof ctx.inject === 'function') {
      ctx.inject(['webServer'], (scope) => {
        applyWebRoutes(scope, this.deck)
      })
    }
  }

  /** Hand the deck to the skills service; returns the provider's disposer. */
  attach(scope) {
    const ctx = scope && typeof scope.get === 'function' ? scope : this.ctx
    let skills
    try {
      skills = ctx && typeof ctx.get === 'function' ? ctx.get('skills') : undefined
    } catch {
      skills = undefined
    }
    if (!skills || typeof skills.registerProvider !== 'function') {
      this.warn('skills 服务不可用，技能提供者未注册')
      return undefined
    }
    let dispose
    try {
      dispose = skills.registerProvider(() => createProvider(this.deck))
    } catch (error) {
      this.warn('registerProvider 失败：' + messageOf(error))
      return undefined
    }
    this.info('技能提供者已注册，数据目录 ' + this.deck.skillsDir)
    return typeof dispose === 'function' ? dispose : undefined
  }

  warn(line) {
    try {
      this.logger?.warn?.(TAG + line)
    } catch {}
  }

  info(line) {
    try {
      const sink = this.logger && (this.logger.info || this.logger.log)
      if (typeof sink === 'function') sink.call(this.logger, TAG + line)
    } catch {}
  }
}

export { PROVIDER_NAME, LIST_PATH, createDeck, createProvider, applyWebRoutes }
