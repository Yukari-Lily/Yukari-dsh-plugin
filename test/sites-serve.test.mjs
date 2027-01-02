/**
 * 发布根的静态应答：默认本地部署没有别的静态服务器，宿主自己提供发布根，
 * 发出来的链接才点得开。这里用真实临时目录走一遍处理器，覆盖目录跳转、
 * 类型、越界与隐藏文件、只读 WebDAV，以及面板改路径之后路由是否跟着走。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { Writable } from 'node:stream'
import { once } from 'node:events'
import { createServer, request } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { apply, API_PATH, DEFAULT_SITE_PATH } from '../host/sites/index.js'

/** Collect everything written to a fake response. */
function response() {
  const chunks = []
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(Buffer.from(chunk))
      callback()
    },
  })
  stream.statusCode = 200
  stream.headers = {}
  stream.setHeader = (name, value) => { stream.headers[name.toLowerCase()] = value }
  stream.text = () => Buffer.concat(chunks).toString('utf8')
  stream.bytes = () => Buffer.concat(chunks)
  return stream
}

async function mount(t) {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'yk-site-serve-'))
  t.after(() => rm(temporary, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))
  const root = path.join(temporary, 'publish')
  const outside = path.join(temporary, 'outside.txt')
  await writeFile(outside, 'secret')
  await mkdir(path.join(root, 'demo'), { recursive: true })
  await writeFile(path.join(root, 'demo', 'index.html'), '<h1>demo</h1>')
  await writeFile(path.join(root, 'demo', 'app.js'), 'console.log(1)')
  await writeFile(path.join(root, 'demo', 'blob.bin'), Buffer.from([0, 1, 2]))
  await writeFile(path.join(root, 'demo', '.env'), 'TOKEN=1')
  await mkdir(path.join(root, 'Some Dir'), { recursive: true })
  await writeFile(path.join(root, 'Some Dir', 'index.html'), 'x')

  const routes = new Map()
  const setups = []
  const ctx = {
    tools: { register: () => {} },
    webServer: {
      register: (value) => {
        if (routes.has(value.path)) throw new Error(`webserver: duplicate prefix route "${value.path}"`)
        routes.set(value.path, value)
        return () => { routes.delete(value.path) }
      },
    },
    connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
    effect: (callback) => { setups.push(Promise.resolve(callback())); return () => {} },
    logger: { warn: () => {}, info: () => {} },
    get: () => undefined,
  }
  apply(ctx, { root, stateRoot: path.join(temporary, 'state'), maxMb: 8, maxFiles: 100 })
  await Promise.all(setups)
  assert.equal(routes.has(DEFAULT_SITE_PATH), true, 'the publish root route is registered')
  /** 每次调用都现取发布根路由：换路径之后调用的就该是新那条。 */
  const siteRoute = () => {
    const route = [...routes.values()].find((value) => value.path !== API_PATH)
    assert.equal(typeof route?.handler, 'function', 'the publish root route is registered')
    return route
  }
  const call = async (target, method = 'GET', headers = {}, body = '') => {
    const res = response()
    await siteRoute().handler({ url: target, method, headers,
      async *[Symbol.asyncIterator]() {
        const bytes = Buffer.from(body)
        yield bytes.subarray(0, 9)
        yield bytes.subarray(9)
      },
    }, res)
    return res
  }
  /** 走真实的 settings 接口换路径，返回新注册的路径。 */
  const moveTo = async (sitePath) => {
    const res = response()
    const payload = Buffer.from(JSON.stringify({ path: sitePath }))
    const req = {
      url: `${API_PATH}/settings`,
      method: 'POST',
      headers: {},
      async *[Symbol.asyncIterator]() { yield payload },
    }
    await routes.get(API_PATH).handler(req, res, { principal: { kind: 'owner' } })
    assert.equal(res.statusCode, 200)
    return siteRoute().path
  }
  return { call, root, routes, moveTo, siteRoute }
}

test('serve: a directory URL answers its index.html', async (t) => {
  const { call } = await mount(t)
  const res = await call('/p/demo/')
  assert.equal(res.statusCode, 200)
  assert.equal(res.headers['content-type'], 'text/html; charset=utf-8')
  assert.equal(res.headers['cache-control'], 'no-cache')
  assert.equal(res.headers['x-content-type-options'], 'nosniff')
  assert.equal(res.headers['content-length'], String(Buffer.byteLength('<h1>demo</h1>')))
  assert.equal(res.text(), '<h1>demo</h1>')
})

test('serve: assets keep their type and unknown suffixes stay binary', async (t) => {
  const { call } = await mount(t)
  const script = await call('/p/demo/app.js')
  assert.equal(script.statusCode, 200)
  assert.equal(script.headers['content-type'], 'text/javascript; charset=utf-8')
  assert.equal(script.text(), 'console.log(1)')

  const blob = await call('/p/demo/blob.bin')
  assert.equal(blob.statusCode, 200)
  assert.equal(blob.headers['content-type'], 'application/octet-stream')
  assert.deepEqual([...blob.bytes()], [0, 1, 2])
})

test('serve: HEAD answers the headers without a body', async (t) => {
  const { call } = await mount(t)
  const res = await call('/p/demo/index.html', 'HEAD')
  assert.equal(res.statusCode, 200)
  assert.equal(res.headers['content-length'], String(Buffer.byteLength('<h1>demo</h1>')))
  assert.equal(res.text(), '')
})

test('serve: a directory URL without the trailing slash redirects to it', async (t) => {
  const { call } = await mount(t)
  const res = await call('/p/demo')
  assert.equal(res.statusCode, 301)
  assert.equal(res.headers.location, '/p/demo/')
})

test('serve: missing paths, the mount root and other methods are refused', async (t) => {
  const { call } = await mount(t)
  assert.equal((await call('/p/')).statusCode, 404)
  assert.equal((await call('/p/nope/')).statusCode, 404)
  assert.equal((await call('/p/demo/nope.html')).statusCode, 404)
  assert.equal((await call('/p/demo/all-images/', 'PROPFIND', { depth: '0' })).statusCode, 404)
  const post = await call('/p/demo/', 'POST')
  assert.equal(post.statusCode, 405)
  assert.equal(post.headers.allow, 'OPTIONS, GET, HEAD, PROPFIND')
})

test('serve: OPTIONS advertises read-only WebDAV', async (t) => {
  const { call } = await mount(t)
  const res = await call('/p/demo/', 'OPTIONS')
  assert.equal(res.statusCode, 200)
  assert.equal(res.headers.dav, '1')
  assert.equal(res.headers.allow, 'OPTIONS, GET, HEAD, PROPFIND')
  assert.equal(res.headers['ms-author-via'], 'DAV')
  assert.equal(res.text(), '')
})

test('serve: write methods remain refused', async (t) => {
  const { call } = await mount(t)
  for (const method of ['PUT', 'DELETE', 'MKCOL', 'MOVE', 'COPY', 'PROPPATCH', 'LOCK', 'UNLOCK']) {
    const res = await call('/p/demo/', method, { depth: '1' })
    assert.equal(res.statusCode, 405, method)
    assert.equal(res.headers.allow, 'OPTIONS, GET, HEAD, PROPFIND', method)
  }
})

test('serve: PROPFIND depth 0 describes one collection without listing children', async (t) => {
  const { call } = await mount(t)
  const res = await call('/p/demo/', 'PROPFIND', { depth: '0' })
  assert.equal(res.statusCode, 207)
  assert.equal(res.headers['content-type'], 'application/xml; charset=utf-8')
  const xml = res.text()
  assert.match(xml, /<D:href>\/p\/demo\/<\/D:href>/)
  assert.match(xml, /<D:collection\/>/)
  assert.equal((xml.match(/<D:response>/g) ?? []).length, 1)
  assert.doesNotMatch(xml, /index\.html/)
  assert.equal((await call('/p/demo/', 'PROPFIND', { depth: '2' })).statusCode, 400)
})

test('serve: PROPFIND honors names, property selection, include and unknown namespaces', async t => {
  const { call } = await mount(t)
  const query = body => call('/p/demo/index.html', 'PROPFIND', { depth: '0' },
    `<?xml version="1.0"?><propfind xmlns="DAV:" xmlns:z="urn:custom">${body}</propfind>`)
  const names = await query('<propname/>')
  assert.equal(names.statusCode, 207)
  assert.match(names.text(), /<D:displayname\/>/)
  assert.doesNotMatch(names.text(), /<D:displayname>index/)
  const mixed = await query('<prop><displayname/><z:displayname/><nope/></prop>')
  assert.match(mixed.text(), /<D:displayname>index.html<\/D:displayname>/)
  assert.doesNotMatch(mixed.text(), /getcontentlength/)
  assert.match(mixed.text(), /200 OK.*<X:displayname xmlns:X="urn:custom"\/><D:nope\/>.*404 Not Found/)
  const missing = await query('<prop><z:only/></prop>')
  assert.doesNotMatch(missing.text(), /200 OK/)
  assert.match(missing.text(), /404 Not Found/)
  const include = await query('<allprop/><include><z:only/></include>')
  assert.match(include.text(), /getcontentlength.*404 Not Found/)
  assert.equal((await query('<propname/><allprop/>')).statusCode, 400)
  for (const input of ['<invalid', '<root/>', '<!DOCTYPE doc><propfind xmlns="DAV:"><allprop/></propfind>']) {
    assert.equal((await call('/p/demo/', 'PROPFIND', {}, input)).statusCode, 400)
  }
  assert.equal((await call('/p/demo/', 'PROPFIND', {}, ' '.repeat(65537))).statusCode, 413)
  const namespace = 'urn:' + 'x'.repeat(4096)
  assert.equal((await query(`<prop xmlns:m="${namespace}"><m:a/><m:b/></prop>`)).statusCode, 400)
})

test('serve: chunked PROPFIND over HTTP rejects oversized bodies without resetting the connection', async t => {
  const { siteRoute } = await mount(t)
  const server = createServer(siteRoute().handler)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  const query = body => new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: server.address().port, path: '/p/demo/', method: 'PROPFIND',
      headers: { depth: '1', 'transfer-encoding': 'chunked' } }, res => {
      res.resume()
      res.on('error', reject)
      res.on('end', () => resolve(res.statusCode))
    })
    req.on('error', reject)
    req.write(body.slice(0, 8))
    req.end(body.slice(8))
  })
  assert.equal(await query(' '.repeat(65537)), 413)
  assert.equal(await query('<propfind xmlns="DAV:"><propname/></propfind>'), 207)
})

test('serve: PROPFIND describes files with size, type and etag', async (t) => {
  const { call } = await mount(t)
  const res = await call('/p/demo/index.html', 'PROPFIND', { depth: '0' })
  assert.equal(res.statusCode, 207)
  const xml = res.text()
  assert.match(xml, /<D:href>\/p\/demo\/index\.html<\/D:href>/)
  assert.match(xml, new RegExp(`<D:getcontentlength>${Buffer.byteLength('<h1>demo</h1>')}</D:getcontentlength>`))
  assert.match(xml, /<D:getcontenttype>text\/html; charset=utf-8<\/D:getcontenttype>/)
  const tag = (await call('/p/demo/index.html', 'HEAD')).headers.etag
  assert.match(tag, /^W\//)
  assert.equal((await call('/p/demo/index.html')).headers.etag, tag)
  assert.ok(xml.includes(`<D:getetag>${tag.replaceAll('"', '&quot;')}</D:getetag>`))
  assert.doesNotMatch(xml, /<D:collection\/>/)
})

test('serve: PROPFIND depth 1 lists served files and hides protected names', async (t) => {
  const { call, root } = await mount(t)
  await symlink(path.dirname(root), path.join(root, 'demo', 'leak'), process.platform === 'win32' ? 'junction' : 'dir')
  const res = await call('/p/demo/', 'PROPFIND', { depth: '1' })
  assert.equal(res.statusCode, 207)
  const xml = res.text()
  assert.equal((xml.match(/<D:response>/g) ?? []).length, 4, 'self plus three servable files')
  for (const name of ['index.html', 'app.js', 'blob.bin']) {
    assert.match(xml, new RegExp(`<D:href>/p/demo/${name.replaceAll('.', '\\.')}</D:href>`), name)
  }
  assert.doesNotMatch(xml, /\.env/)
  assert.doesNotMatch(xml, /leak/)
})

test('serve: PROPFIND without a trailing slash still names the collection', async (t) => {
  const { call } = await mount(t)
  const res = await call('/p/demo', 'PROPFIND', { depth: '0' })
  assert.equal(res.statusCode, 207)
  assert.match(res.text(), /<D:href>\/p\/demo\/<\/D:href>/)
})

test('serve: PROPFIND depth infinity walks directories and encodes names in hrefs', async (t) => {
  const { call, root } = await mount(t)
  await mkdir(path.join(root, 'demo', '子目录'), { recursive: true })
  await writeFile(path.join(root, 'demo', '子目录', '图 1.jpg'), 'jpg')
  const res = await call('/p/demo/', 'PROPFIND')
  assert.equal(res.statusCode, 207)
  const xml = res.text()
  assert.match(xml, /<D:href>\/p\/demo\/%E5%AD%90%E7%9B%AE%E5%BD%95\/<\/D:href>/)
  assert.match(xml, /<D:href>\/p\/demo\/%E5%AD%90%E7%9B%AE%E5%BD%95\/%E5%9B%BE%201\.jpg<\/D:href>/)
  assert.match(xml, /<D:getcontenttype>image\/jpeg<\/D:getcontenttype>/)
})

test('serve: all-images exposes album images as one flat folder gallery', async (t) => {
  const { call, root } = await mount(t)
  await mkdir(path.join(root, 'demo', 'images', 'a'), { recursive: true })
  await writeFile(path.join(root, 'demo', 'images', 'a', 'second.jpg'), 'second')
  await writeFile(path.join(root, 'demo', 'images', 'a', 'first.png'), 'first')
  await writeFile(path.join(root, '..', 'outside.jpg'), 'outside')
  await writeFile(path.join(root, 'demo', 'albums.json'), JSON.stringify([
    { character: 'A', images: ['images/a/second.jpg', '../outside.jpg'] },
    { character: 'B', images: ['images/a/first.png', 'images/a/missing.jpg', 'app.js'] },
  ]))

  const listing = await call('/p/demo/all-images/', 'PROPFIND', { depth: '1' })
  const parent = await call('/p/demo/', 'PROPFIND', { depth: '1' })
  assert.match(parent.text(), /<D:href>\/p\/demo\/all-images\/<\/D:href>/)
  assert.doesNotMatch(parent.text(), /0001\.jpg/)
  const tree = await call('/p/demo/', 'PROPFIND', { depth: 'infinity' })
  assert.match(tree.text(), /all-images\/0001\.jpg/)
  const selected = await call('/p/demo/all-images/', 'PROPFIND', { depth: '1' },
    '<D:propfind xmlns:D="DAV:"><D:prop><D:displayname/></D:prop></D:propfind>')
  assert.match(selected.text(), /<D:displayname>0001\.jpg/)
  assert.doesNotMatch(selected.text(), /getcontentlength/)
  assert.equal(listing.statusCode, 207)
  const xml = listing.text()
  assert.equal((xml.match(/<D:response>/g) ?? []).length, 3, 'self plus the two existing images')
  assert.match(xml, /<D:href>\/p\/demo\/all-images\/<\/D:href>/)
  assert.match(xml, /<D:href>\/p\/demo\/all-images\/0001\.jpg<\/D:href>/)
  assert.match(xml, /<D:href>\/p\/demo\/all-images\/0002\.png<\/D:href>/)
  assert.doesNotMatch(xml, /index\.html|app\.js|second\.jpg|first\.png|outside\.jpg|missing\.jpg/)
  assert.match(xml, /<D:getcontenttype>image\/jpeg<\/D:getcontenttype>/)

  assert.equal((await call('/p/demo/all-images/0001.jpg')).text(), 'second')
  assert.equal((await call('/p/demo/all-images/0002.png')).text(), 'first')
  assert.equal((await call('/p/demo/all-images/0003.jpg')).statusCode, 404)
  assert.equal((await call('/p/demo/all-images/')).statusCode, 404)
  const redirect = await call('/p/demo/all-images')
  assert.equal(redirect.statusCode, 301)
  assert.equal(redirect.headers.location, '/p/demo/all-images/')
  const shallow = await call('/p/demo/all-images/', 'PROPFIND', { depth: '0' })
  assert.equal((shallow.text().match(/<D:response>/g) ?? []).length, 1)
  assert.match(shallow.text(), /<D:collection\/>/)
  const options = await call('/p/demo/all-images/', 'OPTIONS')
  assert.equal(options.statusCode, 200)
  assert.equal(options.headers.dav, '1')
})

test('serve: a fresh directory listing rebuilds numbering and every cached file is rechecked', async t => {
  const { call, root } = await mount(t)
  const site = path.join(root, 'demo')
  const manifest = path.join(site, 'albums.json')
  const photo = '/p/demo/all-images/0001.jpg'
  await writeFile(path.join(site, 'one.jpg'), 'first')
  await writeFile(path.join(site, 'second.jpg'), 'second')
  await writeFile(manifest, JSON.stringify([{ images: ['one.jpg'] }]))
  assert.equal((await call(photo)).text(), 'first')
  await rm(path.join(site, 'one.jpg'))
  assert.equal((await call(photo, 'HEAD')).statusCode, 404)
  await writeFile(manifest, JSON.stringify([{ images: ['second.jpg'] }]))
  await call('/p/demo/all-images/', 'PROPFIND', { depth: '1' })
  assert.equal((await call(photo)).text(), 'second')
})

test('serve: all-images merges photos from every gallery site', async (t) => {
  const { call, root } = await mount(t)
  await mkdir(path.join(root, 'demo', 'images', 'a'), { recursive: true })
  await writeFile(path.join(root, 'demo', 'images', 'a', 'one.jpg'), 'one')
  await writeFile(path.join(root, 'demo', 'albums.json'), JSON.stringify([
    { images: ['images/a/one.jpg'] },
  ]))

  await mkdir(path.join(root, 'other', 'orig'), { recursive: true })
  await writeFile(path.join(root, 'other', 'orig', 'p1.jpg'), 'three')
  await writeFile(path.join(root, 'other', 'orig', 'p2.jpg'), 'two')
  await writeFile(path.join(root, 'other', 'data.js'), `window.ALBUM=${JSON.stringify([
    { n: 1, kind: 'p', id: 'p1' },
    { n: 2, kind: 'v', id: 'v1', src: 'video/v1.mp4' },
    { n: 3, kind: 'p', id: 'p2' },
  ])};\n`)

  await mkdir(path.join(root, 'plain'), { recursive: true })
  await writeFile(path.join(root, 'plain', 'index.html'), 'plain')
  assert.equal((await call('/p/plain/all-images/', 'PROPFIND', { depth: '0' })).statusCode, 404)

  const res = await call('/p/demo/all-images/', 'PROPFIND', { depth: '1' })
  assert.equal(res.statusCode, 207)
  const xml = res.text()
  assert.equal((xml.match(/<D:response>/g) ?? []).length, 4, 'self plus three photos')
  assert.match(xml, /<D:href>\/p\/demo\/all-images\/0001\.jpg<\/D:href>/)
  assert.match(xml, /<D:href>\/p\/demo\/all-images\/0002\.jpg<\/D:href>/)
  assert.match(xml, /<D:href>\/p\/demo\/all-images\/0003\.jpg<\/D:href>/)

  assert.equal((await call('/p/demo/all-images/0001.jpg')).text(), 'one')
  assert.equal((await call('/p/demo/all-images/0002.jpg')).text(), 'three')
  assert.equal((await call('/p/demo/all-images/0003.jpg')).text(), 'two')
})

test('serve: traversal cannot leave the publish root', async (t) => {
  const { call } = await mount(t)
  assert.equal((await call('/p/%2e%2e/outside.txt')).statusCode, 404, 'an encoded dot segment is refused')
  assert.equal((await call('/p/demo/%5c..%5coutside.txt')).statusCode, 404, 'backslashes never separate on win32 either')
  assert.equal((await call('/p/demo%2F..%2F..%2Foutside.txt')).statusCode, 404, 'an encoded slash is refused')
  assert.equal((await call('/p/demo/%E0%A4%A')).statusCode, 400, 'a malformed escape is a bad request')
})

test('serve: hidden names and files outside the root never arrive', async (t) => {
  const { call, root } = await mount(t)
  assert.equal((await call('/p/demo/.env')).statusCode, 404, 'dot files are not served')
  assert.equal((await call('/p/Some%20Dir/')).statusCode, 404, 'a directory that is not a valid slug is not served')
  await symlink(path.dirname(root), path.join(root, 'demo', 'leak'), process.platform === 'win32' ? 'junction' : 'dir')
  const leak = await call('/p/demo/leak/outside.txt')
  assert.equal(leak.statusCode, 403, 'a symlink pointing outside the root is refused')
  assert.equal(leak.text(), '')
})

test('serve: a path change moves the publish root and drops the old prefix', async (t) => {
  const { call, routes, moveTo } = await mount(t)
  assert.equal(await moveTo('/sites'), '/sites', 'the route follows the saved path')
  assert.equal(routes.has('/p'), false, 'the old prefix is no longer answered')
  assert.equal((await call('/sites/demo/')).statusCode, 200)
  assert.equal((await call('/sites/demo/')).text(), '<h1>demo</h1>')
  assert.equal((await call('/p/demo/')).statusCode, 404, 'a request on the old prefix finds no site handler')
  const redirect = await call('/sites/demo')
  assert.equal(redirect.statusCode, 301)
  assert.equal(redirect.headers.location, '/sites/demo/', 'the redirect keeps the configured prefix')
  const propfind = await call('/sites/demo/', 'PROPFIND', { depth: '0' })
  assert.match(propfind.text(), /<D:href>\/sites\/demo\/<\/D:href>/, 'WebDAV hrefs follow the configured prefix')
})
