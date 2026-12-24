// How much of a file a process has written, from what Linux knows about its open files.
// Never look at the file itself: on NFS, asking for the size of a file being written blocks until every
// pending write has reached the server, which leaves unkillable processes behind for the whole copy.
import { readdir, readFile, readlink } from 'node:fs/promises'
import { ENV } from './config.ts'

const read = (path: string) => readFile(`${ENV.procDir}/${path}`, 'utf8').catch(() => '')

/** Bytes that `program` has written to a file it has open in `dir` (as the program sees it), or null if there is none. */
export async function bytesWritten(program: string, dir: string): Promise<number | null> {
  let furthest: number | null = null
  for (const pid of (await readdir(ENV.procDir).catch(() => [])).filter((d) => /^\d+$/.test(d))) {
    if ((await read(`${pid}/comm`)).trim() !== program) continue
    for (const fd of await readdir(`${ENV.procDir}/${pid}/fd`).catch(() => [])) {
      const target = await readlink(`${ENV.procDir}/${pid}/fd/${fd}`).catch(() => '')
      if (!target.startsWith(`${dir}/`)) continue
      const pos = Number((await read(`${pid}/fdinfo/${fd}`)).match(/^pos:\s*(\d+)/m)?.[1] ?? 0)
      furthest = Math.max(furthest ?? 0, pos)
    }
  }
  if (furthest === null) return null
  // Writes wait in memory first, several GB of them, so take off what has not been sent yet.
  const mem = await read('meminfo')
  const waiting = ['Dirty', 'Writeback'].reduce((a, k) => a + Number(mem.match(new RegExp(`^${k}:\\s*(\\d+) kB`, 'm'))?.[1] ?? 0) * 1024, 0)
  return Math.max(0, furthest - waiting)
}
