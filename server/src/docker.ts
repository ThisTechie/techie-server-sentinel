import http from 'node:http'

export interface DockerContainer {
  Id: string
  Names: string[]
  Image: string
  State: string
  Status: string
}

export interface DockerInspect {
  Id: string
  Name: string
  RestartCount: number
  Image: string
  Config: { Image: string; Labels?: Record<string, string> | null }
  HostConfig?: { NetworkMode?: string }
  State: {
    Status: string
    Running: boolean
    Restarting: boolean
    Pid: number
    StartedAt: string
    Health?: { Status: string; FailingStreak: number; Log?: { Output: string }[] }
  }
  NetworkSettings: { Networks: Record<string, { IPAddress: string }> }
}

export interface DockerImage {
  Id: string
  Created?: string
  RepoDigests: string[] | null
  RepoTags: string[] | null
  Config?: { Labels?: Record<string, string> | null }
}

/** Minimal Docker Engine API client over the local socket. Read-only by design (ADR-0003). */
export function dockerGet<T>(path: string, timeoutMs = 5000): Promise<T> {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath: '/var/run/docker.sock', path, method: 'GET', timeout: timeoutMs }, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (d) => (body += d))
      res.on('end', () => {
        if ((res.statusCode ?? 500) >= 400) reject(new Error(`docker ${path}: HTTP ${res.statusCode}`))
        else {
          try {
            resolve(JSON.parse(body) as T)
          } catch (e) {
            reject(e)
          }
        }
      })
    })
    req.on('timeout', () => req.destroy(new Error('docker API timed out')))
    req.on('error', reject)
    req.end()
  })
}

export const listContainers = () => dockerGet<DockerContainer[]>('/containers/json?all=1')
export const inspectContainer = (name: string) => dockerGet<DockerInspect>(`/containers/${encodeURIComponent(name)}/json`)
export const inspectImage = (id: string) => dockerGet<DockerImage>(`/images/${encodeURIComponent(id)}/json`)
