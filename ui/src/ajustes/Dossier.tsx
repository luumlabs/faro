import { useCallback, useEffect, useState } from 'react'
import { api } from '../api/store.ts'
import { t } from '../i18n/index.ts'
import { useAct } from './acts.ts'
import { Fail, Faint, Line, Remove, Section, Word } from './parts.tsx'

interface DossierNode {
  id: string
  domain: string
  layer: 1 | 2 | 3 | 4
  title: string
  summary: string
  confidence: number
  confirmations: number
  updatedAt: string
}

interface DossierView {
  layers: {
    core: DossierNode[]
    active: DossierNode[]
    pulse: DossierNode[]
    hypotheses: DossierNode[]
  }
  stats: {
    totalNodes: number
    totalEdges: number
    embeddedNodes: number
    lastRunAt: string | null
  }
}

export function Dossier() {
  const [data, setData] = useState<DossierView | null>(null)
  const [researching, setResearching] = useState(false)
  const { busy, failed, run } = useAct()

  const load = useCallback(async () => {
    try {
      const res = await api().get<DossierView>('/api/dossier')
      setData(res)
    } catch {
      // Quiet if offline
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const triggerResearch = () => {
    if (researching) return
    setResearching(true)
    void run(async () => {
      const res = await api().post<{ dossier?: DossierView }>('/api/dossier/research', { force: true })
      if (res?.dossier) setData(res.dossier)
      else await load()
    }).finally(() => setResearching(false))
  }

  const confirmNode = (id: string) => {
    void run(async () => {
      await api().patch(`/api/dossier/nodes/${encodeURIComponent(id)}`, { confirm: true })
      await load()
    })
  }

  const removeNode = (id: string) => {
    void run(async () => {
      await api().del(`/api/dossier/nodes/${encodeURIComponent(id)}`)
      await load()
    })
  }

  const renderGroup = (title: string, nodes: DossierNode[], showConfirm = false) => {
    if (!nodes.length) return null
    return (
      <>
        <Faint>{title}</Faint>
        {nodes.slice(0, 12).map((n) => (
          <Line key={n.id} label={<span className="selectable">{n.title}</span>} detail={n.summary}>
            {showConfirm && (
              <Word disabled={busy} onClick={() => confirmNode(n.id)}>
                {t('ajustes.dossierConfirmar')}
              </Word>
            )}
            <Remove busy={busy} onRemove={() => removeNode(n.id)} />
          </Line>
        ))}
      </>
    )
  }

  const stats = data?.stats
  const total = stats?.totalNodes ?? 0

  return (
    <Section label={t('ajustes.dossierTitulo')}>
      <Line
        label={t('ajustes.dossierQue')}
        detail={stats && total > 0 ? t('ajustes.dossierResumen', { nodes: stats.totalNodes, edges: stats.totalEdges }) : undefined}
      >
        <Word disabled={busy || researching} onClick={triggerResearch}>
          {researching ? t('ajustes.dossierInvestigando') : t('ajustes.dossierInvestigar')}
        </Word>
      </Line>
      {data && total === 0 && <Faint>{t('ajustes.dossierVacio')}</Faint>}
      {data && renderGroup(t('ajustes.dossierNucleo'), data.layers.core)}
      {data && renderGroup(t('ajustes.dossierPulso'), data.layers.pulse)}
      {data && renderGroup(t('ajustes.dossierActivos'), data.layers.active)}
      {data && renderGroup(t('ajustes.dossierHipotesis'), data.layers.hypotheses, true)}
      <Fail>{failed}</Fail>
    </Section>
  )
}
