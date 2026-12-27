// 内存 WebDAV 服务，供各组测试模拟同步目录。只监听回环地址。
import http from 'node:http'

/** 在系统分配的回环端口上启动 HTTP 服务。 */
export async function listen(handler) {
  const server = http.createServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}

export const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, PUT, DELETE, MKCOL, PROPFIND, OPTIONS',
  'Access-Control-Allow-Headers': 'authorization, cache-control, content-type, accept, depth, if-match, if-none-match, if-unmodified-since',
  'Access-Control-Expose-Headers': 'ETag, Last-Modified',
}

/**
 * 内存 WebDAV：只实现同步用到的方法，记录每个请求的路径、口令、请求体和状态码。请求体和文件内容都是 Buffer。
 * `dirs` 为 null 时不检查目录，任何路径都能写入；设为目录集合后按 RFC 4918 检查：
 * 写入不存在的目录回复 409，MKCOL 只建一级，目标已存在回复 405、上级不存在回复 409。
 */
export async function startMockDav({ user: expectedUser, password }) {
  const files = new Map()
  const requests = []
  const state = { dirs: null }
  const parentOf = (path) => path.replace(/[^/]*\/?$/, '')
  let seq = 0
  const server = await listen((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      if (req.method === 'OPTIONS') { res.writeHead(204, cors); res.end(); return }
      const body = Buffer.concat(chunks)
      const [scheme, encoded] = (req.headers.authorization ?? '').split(' ')
      const [user, pass] = scheme === 'Basic' ? Buffer.from(encoded ?? '', 'base64').toString('utf8').split(':') : []
      const path = (req.url ?? '/').split('?')[0]
      const request = { method: req.method, path, user, pass, body, status: 0 }
      requests.push(request)
      const writeHead = res.writeHead.bind(res)
      res.writeHead = (status, headers) => { request.status = status; return writeHead(status, headers) }
      if (user !== expectedUser || pass !== password) { res.writeHead(401, cors); res.end(); return }
      const existing = files.get(path)
      if (req.method === 'MKCOL') {
        if (!state.dirs || state.dirs.has(path) || files.has(path)) { res.writeHead(405, cors); res.end(); return }
        if (!state.dirs.has(parentOf(path))) { res.writeHead(409, cors); res.end(); return }
        state.dirs.add(path)
        res.writeHead(201, cors); res.end(); return
      }
      if (req.method === 'PROPFIND') {
        if (state.dirs && !state.dirs.has(path)) { res.writeHead(404, cors); res.end(); return }
        const entries = [...files].filter(([file]) => parentOf(file) === path)
          .map(([file, { body }]) => `<D:response><D:href>${file}</D:href><D:propstat><D:prop><D:getcontentlength>${body.length}</D:getcontentlength></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`)
        res.writeHead(207, { ...cors, 'Content-Type': 'application/xml; charset=utf-8' })
        res.end(`<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">${entries.join('')}</D:multistatus>`)
        return
      }
      if (req.method === 'DELETE') { res.writeHead(files.delete(path) ? 204 : 404, cors); res.end(); return }
      if (req.method === 'PUT' && state.dirs && !state.dirs.has(parentOf(path))) { res.writeHead(409, cors); res.end(); return }
      if (req.method === 'GET') {
        if (!existing) { res.writeHead(404, cors); res.end(); return }
        res.writeHead(200, { ...cors, 'Content-Type': 'application/json', ETag: existing.etag })
        res.end(existing.body)
        return
      }
      if (req.method === 'PUT') {
        const ifMatch = req.headers['if-match']
        if ((req.headers['if-none-match'] === '*' && existing) || (typeof ifMatch === 'string' && existing?.etag !== ifMatch)) {
          res.writeHead(412, cors); res.end(); return
        }
        const etag = `"e${++seq}"`
        files.set(path, { body, etag })
        // 覆盖时按常见 WebDAV 服务回复 204 No Content，新建时回复 201。
        res.writeHead(existing ? 204 : 201, { ...cors, ETag: etag })
        res.end()
        return
      }
      res.writeHead(405, cors)
      res.end()
    })
  })
  return {
    ...server,
    files,
    requests,
    /** 开始按目录检查，`paths` 是已存在的目录；传 null 恢复为不检查。 */
    useDirs(paths) { state.dirs = paths && new Set(['/', ...paths]) },
    hasDir: (path) => !!state.dirs?.has(path),
  }
}
