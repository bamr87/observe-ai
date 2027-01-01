import { useMemo, useState } from 'react'
import { HeatStrip, bucketTimes } from '@/dashboard/activity'
import { dateText, period } from '@/dashboard/explorer'
import {
  distinctEvents,
  laneName,
  scopes,
  type Group,
  type Dimension,
  type Pin,
} from './review-model'

export function ReviewMap({
  groups,
  pin,
  pick,
}: {
  groups: Group[]
  pin?: Pin
  pick: (pin?: Pin) => void
}) {
  const [dimension, change] = useState<Dimension>(pin?.dimension ?? 'provider')
  const { data, lanes, max } = useMemo(() => {
    const events = distinctEvents(groups)
    const data =
      pin && pin.origin != null
        ? { start: pin.origin, step: pin.end - pin.start }
        : bucketTimes(events.map((e) => e.at))
    const by = new Map<string, { name: string; cells: number[]; count: number }>()
    let max = 0
    for (const e of events) {
      const name = laneName(e, dimension)
      const i = Math.floor((e.at - data.start) / data.step)
      if (i < 0 || i >= 24) continue
      const row = by.get(name) ?? { name, cells: Array(24).fill(0), count: 0 }
      max = Math.max(max, ++row.cells[i])
      row.count++
      by.set(name, row)
    }
    return { data, lanes: [...by.values()].sort((a, b) => b.count - a.count), max }
  }, [groups, dimension, pin])
  return (
    <div className="rv-map">
      <div className="rv-line">
        <b>Flagged events by</b>
        <select
          aria-label="Group heat map"
          value={dimension}
          onChange={(e) => {
            change(e.target.value as Dimension)
            pick()
          }}
        >
          {Object.entries(scopes).map(([id, name]) => (
            <option key={id} value={id}>
              {name}
            </option>
          ))}
        </select>
        <span>Select a cell to filter · peak {max.toLocaleString()} events</span>
        {pin && (
          <button className="ml-auto" onClick={() => pick()}>
            Clear interval
          </button>
        )}
      </div>
      {lanes.length > 0 && (
        <div className="rv-grid">
          <div className="rv-lane">
            <span>Local time</span>
            <div className="flex-1 flex justify-between">
              <span>{dateText(data.start)}</span>
              <span>{dateText(data.start + 24 * data.step)}</span>
            </div>
            <span>Total</span>
          </div>
          {lanes.map((lane) => (
            <div key={lane.name} className="rv-lane">
              <span title={lane.name} className="truncate">
                {lane.name}
              </span>
              <HeatStrip
                data={data}
                label={lane.name}
                cells={lane.cells}
                metric="Flagged events"
                scale={max}
                selected={
                  pin?.label === lane.name ? (pin.start - data.start) / data.step : undefined
                }
                select={(i) => {
                  const start = data.start + i * data.step
                  pick(
                    pin?.label === lane.name && pin.start === start
                      ? undefined
                      : {
                          dimension,
                          label: lane.name,
                          start,
                          end: start + data.step,
                          origin: data.start,
                        },
                  )
                }}
              />
              <span>{lane.count.toLocaleString()}</span>
            </div>
          ))}
        </div>
      )}
      {pin && (
        <p>
          {pin.label} · {period({ start: pin.start, step: pin.end - pin.start }, 0)}
        </p>
      )}
    </div>
  )
}
