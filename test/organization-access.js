/* global describe, it, before, after */
const assert = require('assert')
const http = require('http')
const restify = require('restify')
const mongoose = require('mongoose')

// models are defined over a connection that is never opened
const mongodb = require.resolve('../core/lib/mongodb')
require(mongodb)
const db = mongoose.createConnection()
require.cache[mongodb].exports = { db, connection: db }

const router = require('../core/router')
const Customer = require('../core/entity/customer').Entity

const oid = () => new mongoose.Types.ObjectId()
const ORG_A = { _id: oid(), name: 'org-a' }
const ORG_B = { _id: oid(), name: 'org-b' }

const ENTITIES = {
  task: require('../core/entity/task'),
  file: require('../core/entity/file'),
  job: require('../core/entity/job')
}
const modelOf = (name) => {
  const mod = ENTITIES[name]
  return (mod.Entity || mod[name[0].toUpperCase() + name.slice(1)] || mod)
}

const SECRET = 'a'.repeat(64)
const docs = {}
const add = (org, acl) => {
  const _id = oid()
  docs[String(_id)] = { _id, customer: org?._id, customer_id: org?._id, acl, secret: SECRET }
  return String(_id)
}

describe('Access to resources by organization and acl', () => {
  let server, port
  const originals = []
  const stub = (obj, key, fn) => { originals.push([obj, key, obj[key]]); obj[key] = fn }

  before(done => {
    stub(Customer, 'findOne', (query, next) => {
      next(null, [ORG_A, ORG_B].find(org => org.name === query.name))
    })
    for (const name in ENTITIES) {
      stub(modelOf(name), 'findById', (id, next) => next(null, docs[String(id)] || null))
    }

    server = restify.createServer()
    server.use((req, res, next) => {
      res.sendError = (err) => res.send(err.statusCode || 500, err.message)
      next()
    })
    const session = (req, res, next) => {
      const credential = req.headers['x-credential']
      const org = ORG_A
      req.user = { email: req.headers['x-email'] || 'one@a.com', credential }
      req.session = {
        credential,
        customer: { id: String(org._id), name: org.name },
        customer_name: org.name,
        member: { tags: [{ k: 'Group', v: 'Operator' }] }
      }
      next()
    }
    for (const name in ENTITIES) {
      server.get(`/:customer/${name}/:${name}`,
        session,
        router.resolve.customerNameToEntity({ required: true }),
        router.ensureCustomer,
        router.resolve.idToEntity({ param: name, required: true }),
        router.ensureAllowed({ entity: { name } }),
        (req, res, next) => { res.send(200, 'ok'); next() }
      )
    }
    server.get('/session/task/:task', session,
      (req, res, next) => { req.customer = req.session.customer; next() },
      router.resolve.idToEntity({ param: 'task', required: true }),
      (req, res, next) => { res.send(200, 'ok'); next() }
    )
    server.get('/task/:task/secret/:secret',
      router.resolve.idToEntity({ param: 'task', required: true }),
      router.requireSecret('task'),
      (req, res, next) => { res.send(200, 'ok'); next() }
    )
    server.listen(0, '127.0.0.1', () => { port = server.address().port; done() })
  })

  after(done => {
    for (const [obj, key, fn] of originals) { obj[key] = fn }
    server.close(done)
  })

  const get = (path, credential, email) => new Promise((resolve, reject) => {
    const headers = { 'x-credential': credential || 'none', connection: 'close' }
    if (email) { headers['x-email'] = email }
    const req = http.get({ port, host: '127.0.0.1', path, headers, agent: false }, res => {
      res.resume()
      res.on('end', () => resolve(res.statusCode))
    })
    req.setTimeout(1500, () => req.destroy(new Error('no response')))
    req.on('error', reject)
  })

  for (const name in ENTITIES) {
    for (const credential of ['viewer', 'user', 'agent', 'manager', 'admin', 'owner', 'integration', 'root']) {
      it(`${credential} cannot read a ${name} of another organization`, async () => {
        const id = add(ORG_B, ['one@a.com'])
        assert.strictEqual(await get(`/org-a/${name}/${id}`, credential), 404)
      })
    }
    it(`admin reads a ${name} of its organization`, async () => {
      assert.strictEqual(await get(`/org-a/${name}/${add(ORG_A, [])}`, 'admin'), 200)
    })
    it(`user in the acl reads a ${name}`, async () => {
      assert.strictEqual(await get(`/org-a/${name}/${add(ORG_A, ['One@A.com'])}`, 'user'), 200)
    })
    it(`user allowed by tag reads a ${name}`, async () => {
      assert.strictEqual(await get(`/org-a/${name}/${add(ORG_A, ['Group:Operator'])}`, 'user'), 200)
    })
    it(`user out of the acl is rejected on a ${name}`, async () => {
      assert.strictEqual(await get(`/org-a/${name}/${add(ORG_A, ['two@a.com'])}`, 'user'), 403)
    })
    it(`empty acl is rejected with a response on a ${name}`, async () => {
      assert.strictEqual(await get(`/org-a/${name}/${add(ORG_A, [])}`, 'user'), 403)
    })
  }

  it('works when the organization comes from the session', async () => {
    assert.strictEqual(await get(`/session/task/${add(ORG_A, [])}`, 'admin'), 200)
    assert.strictEqual(await get(`/session/task/${add(ORG_B, [])}`, 'admin'), 404)
  })

  it('keeps the routes validated by secret', async () => {
    const id = add(ORG_B, [])
    assert.strictEqual(await get(`/task/${id}/secret/${SECRET}`), 200)
    assert.notStrictEqual(await get(`/task/${id}/secret/${'b'.repeat(64)}`), 200)
  })

  it('resources without organization are still resolved', async () => {
    assert.strictEqual(await get(`/org-a/job/${add(null, ['one@a.com'])}`, 'user'), 200)
  })
})
