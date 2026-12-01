import { Tailnet as BaseTunnel } from '../../shared/tailnet.ts'
import { tailnetHostname } from './app-profile.ts'
import { paths } from './paths'
import { t } from './i18n/index.ts'

export type { TailnetStatus } from '../../shared/tailnet.ts'

export class Tailnet extends BaseTunnel {
  constructor(port: number, proxyKey: string, allowed: () => boolean = () => true) {
    super(port, proxyKey, { binary: paths.tsnet, data: paths.data, hostname: tailnetHostname, allowed, message: (key, params) => t(`tailnet.${key}`, params) })
  }
}
