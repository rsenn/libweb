import { decode, deserializeSymbol, encode, register, serializeSymbol } from './structured-data.js';

export { register, serializeSymbol, deserializeSymbol };

const IdSequencer = (start = 0, typedArr = Uint32Array, a) => ((a = new typedArr([start])), () => a[0]++);
const StringLength = str => str.replace(/\x1b\[[^m]*m/g, '').length;
const PadEnd = (str, n, ch = ' ') => str + ch.repeat(Math.max(0, n - StringLength(str)));
const Color = (str, ...args) => `\x1b[${args.join(';')}m${str}\x1b[0m`;
const IsUpper = s => s.toUpperCase(s) == s;
const Log = (...args) => console.log(...args);
const LogMethod = (className, method, ...args) =>
  Log(
    PadEnd(
      className + Color('.', 1, 36) + Color(method, ...(method == 'constructor' ? [38, 5, 165] : method.startsWith('on') && method.length > 2 ? [38, 5, IsUpper(method[2]) ? 40 : 45] : [38, 5, 208])),
      25,
    ),
    ...args,
  );

const Compact = console.config ? () => console.config({ compact: true }) : () => '';
const idSymbol = Symbol.for('rpcid');

function isObject(value) {
  return typeof value == 'object' && value != null;
}

function isFunction(value) {
  return typeof value == 'function';
}

function isThenable(value) {
  return isObject(value) && isFunction(value.then);
}

function getPrototypeName(proto) {
  return proto[Symbol.toStringTag] ?? proto.constructor?.name;
}

/** @interface MessageReceiver */
export class MessageReceiver {
  static [Symbol.hasInstance](instance) {
    return 'onmessage' in instance;
  }

  /** @abstract */
  onmessage(msg) {
    throw new Error(`MessageReceiver.onmessage unimplemented`);
  }
}

/** @interface MessageTransmitter */
export class MessageTransmitter {
  static [Symbol.hasInstance](instance) {
    return isFunction(sendMessage);
  }

  /** @abstract */
  sendMessage() {
    throw new Error(`MessageReceiver.sendMessage unimplemented`);
  }
}

/**
 * @interface MessageTransceiver
 * @mixes MessageReceiver
 * @mixes MessageTransmitter
 */
export function MessageTransceiver() {}

define(MessageTransceiver.prototype, MessageReceiver.prototype, MessageTransmitter.prototype);

Object.defineProperty(MessageTransceiver, Symbol.hasInstance, {
  value: instance => [MessageReceiver, MessageTransmitter].every(ctor => ctor[Symbol.hasInstance](instance)),
});

export const codecs = {
  none() {
    return {
      name: 'none',
      encode: v => v,
      decode: v => v,
    };
  },
  json(verbose = false) {
    return {
      name: 'json',
      encode: v => JSON.stringify(v, ...(verbose ? [null, 2] : [])),
      decode: v => JSON.parse(v),
    };
  },
  async bjson() {
    const { write, read } = await import('bjson');

    return { name: 'bjson', encode: v => write(v), decode: v => read(v) };
  },
  async js(verbose = false) {
    const { inspect } = await import('inspect');

    return {
      name: 'js',
      encode: v => inspect(v, { colors: false, compact: verbose ? false : -2, reparseable: true }),
      decode: v => eval(`(${v})`),
    };
  },
};

export function RPCApi(connection) {
  let api;
  api = define(new.target ? this : new RPCApi(c), { connection });

  return api;
}

for(let cmd of ['list', 'new', 'methods', 'properties', 'keys', 'names', 'symbols', 'call', 'set', 'get']) RPCApi.prototype[cmd] = MakeCommandFunction(cmd, o => o.connection);

export function RPCProxy(connection) {
  let obj = define(new.target ? this : new RPCProxy(c), { connection });

  return new Proxy(obj, {});
}

export function RPCObject(instance, connection) {
  let obj = define(new.target ? this : new RPCObject(instance), { connection, instance });

  return api.methods({ instance }).then(r => Object.assign(obj, r));
}

define(RPCObject.prototype, { [Symbol.toStringTag]: 'RPCObject' });

export function RPCFactory(api) {
  async function Factory(opts) {
    if(typeof opts == 'string') {
      const name = opts;
      opts = { class: name };
    }
    const instance = await api.new(opts);
    const { connection } = api;
    const obj = Object.setPrototypeOf(define({}, { instance, connection }), RPCObject.prototype);

    return define(obj, await api.methods(instance));
  }

  return Factory;
}

RPCFactory.prototype = function() {};

define(RPCFactory.prototype, { [Symbol.toStringTag]: 'RPCFactory' });

/* a remote object as an argument, only its id travels */
class InstanceRef {
  static [serializeSymbol](ref) {
    return ref.key;
  }

  static [deserializeSymbol](key) {
    return new InstanceRef(key);
  }

  constructor(key) {
    this.key = key;
  }
}

register(InstanceRef, 'rpc.instance');

export function EncodeValue(arg) {
  if(isObject(arg)) {
    if(arg[idSymbol] !== undefined) return new InstanceRef(arg[idSymbol]);
    if(arg instanceof RPCObject) return new InstanceRef(arg.instance);
  }

  return arg;
}

export function DecodeValue(arg, instances) {
  return arg instanceof InstanceRef ? instances[arg.key] : arg;
}

/**
 * @interface Connection
 *
 * @param      {Object}   codec
 * @param      {Boolean}  verbose
 *
 */
export class Connection {
  static fromSocket = new WeakMap();

  constructor(codec, verbose) {
    codec ??= 'json';

    define(this, {
      makeId: IdSequencer(0),
      exception: null,
      log: verbose ? (arg, ...args) => LogMethod(getPrototypeName(this), arg, ...args) : () => {},
    });

    define(this, typeof codec == 'string' && codecs[codec] ? { codecName: codec, codec: codecs[codec]() } : {});
    define(this, typeof codec == 'object' && codec.name ? { codecName: codec.name, codec } : {});

    (this.constructor ?? Connection).set.add(this);
  }

  error(message) {
    this.log(`ERROR: ${message}`);
    this.exception = new Error(message);
    this.log('error(', message, ')');
    /* a browser WebSocket takes only 1000 or 3000-4999 and 123 bytes */
    this.close(4002, message.replace(/[^\x20-\x7e]/g, '?').slice(0, 123));
    return this.exception;
  }

  close(status = 1000, reason = 'closed') {
    this.log('close(', status, reason, ')');
    this.socket?.close(status, reason);
    delete this.fd;
    this.connected = false;
  }

  onmessage(msg) {
    const { codec } = this;

    if(!msg) return;
    if(typeof msg == 'string' && msg.trim() == '') return;
    let data;

    try {
      data = decode(codec.decode((msg && msg.data) || msg));
    } catch(err) {
      this.error(`cannot decode message: ${err.message}`);
      this.cleanup?.();
      return;
    }

    let response = this.processMessage(data);
    //this.log('onmessage', response);

    if(isThenable(response)) response.then(r => this.sendReply(r));
    else if(response !== undefined) this.sendReply(response);
  }

  /* a result that cannot be encoded is answered with the error */
  sendReply(reply) {
    const failed = error => {
      if(reply.id === undefined) throw error;

      return this.sendMessage({ id: reply.id, ...Respond(false, error) });
    };

    try {
      return this.sendMessage(reply);
    } catch(error) {
      return failed(error);
    }
  }

  processMessage(data) {
    this.log('processMessage', { data });
    throw new Error('Virtual method');
  }

  onopen() {
    this.log('onopen', Compact(), this.socket);
  }

  onconnect() {
    this.log('onconnect', Compact(), this.socket);
  }

  onpong(data) {
    this.log('onpong', Compact(), data);
  }

  onerror(error) {
    this.log('onerror', error ? ` (${error})` : '');
    this.connected = false;
    this.cleanup();
  }

  onclose(code, why) {
    this.log('onclose', code, why ? ` (${why})` : '');
    this.connected = false;
    this.cleanup();
  }

  sendMessage(obj) {
    this.log('sendMessage', Compact(), obj);

    /* these carry ArrayBuffers as they are, the others need base64 */
    const binary = this.codecName == 'none' || this.codecName == 'bjson';
    const msg = this.codec.encode(encode(obj, { binary }));

    if(this.send) return this.send(msg);
    else if(this.socket) return this.socket.send(msg);
  }
}

define(Connection.prototype, { [Symbol.toStringTag]: 'RPCConnection' });
define(Connection, { codecs });

Connection.list = [];

export const RPC_PARSE_ERROR = -32700;
export const RPC_INVALID_REQUEST = -32600;
export const RPC_METHOD_NOT_FOUND = -32601;
export const RPC_INVALID_PARAMS = -32602;
export const RPC_INTERNAL_ERROR = -32603;
export const RPC_SERVER_ERROR_BASE = -32000; /* to -32099 */

/**
 * @class FactoryEndpoint
 *
 * @param      {Object}   classes
 * @param      {Object}   instances
 *
 */
export function FactoryEndpoint(classes, verbose, instances = {}) {
  const makeId = IdSequencer(0);

  const log = verbose ? (...args) => LogMethod('FactoryEndpoint', ...args) : () => {};

  return {
    new(name, args = []) {
      let obj, ret, instance;

      try {
        obj = new classes[name](...args.map(a => DecodeValue(a, instances)));
        instance = makeId();
        instances[instance] = obj;
      } catch({ message, stack }) {
        return Respond(false, { message, stack });
      }
      log('new', Compact(), { name, args, instance });

      return Respond(true, { type: 'instance', key: instance });
    },
    list() {
      return Respond(true, Object.keys(classes));
    },
    delete(instance) {
      return Respond(delete instances[instance]);
    },
    invoke: instance((obj, method, params = []) => {
      if(method in obj && isFunction(obj[method])) {
        const result = obj[method](...params.map(a => DecodeValue(a, instances)));
        if(isThenable(result)) return result.then(result => Respond(true, result)).catch(error => Respond(false, error));
        return Respond(true, result);
      }
      return Respond(false, { message: `No such method on object #${instance}: ${method}` });
    }),
    keys: instance((obj, enumerable = true) =>
      Respond(true, GetProperties(obj, enumerable ? obj => ('keys' in obj && isFunction(obj.keys) ? [...obj.keys()] : Object.keys(obj)) : obj => Object.getOwnPropertyNames(obj))),
    ),
    names: instance((obj, enumerable = true) =>
      Respond(
        true,
        GetProperties(
          obj,
          Object.getOwnPropertyNames,
          (proto, depth) => proto != Object.prototype,
          (prop, obj, proto, depth) => isNaN(+prop),
        ),
      ),
    ),
    symbols: instance((obj, enumerable = true) =>
      Respond(
        true,
        GetProperties(obj, Object.getOwnPropertySymbols).map(sym => sym.description),
      ),
    ),
    properties: instance(members(v => !isFunction(v))),
    methods: instance(members(v => isFunction(v))),
    get: instance((obj, property, instance) => {
      if(property in obj /* && !isFunction(obj[property])*/) {
        const result = obj[property];
        return Respond(true, result);
      }

      return Respond(false, { message: `No such property on object #${instance}: ${property}` });
    }),
    set: instance((obj, property, value) => Respond(true, (obj[property] = value))),
  };

  function instance(fn) {
    return (key, ...args) => (key in instances ? fn(instances[key], ...args) : Respond(false, { message: `No such object #${key}` }));
  }

  function members(pred = v => !isFunction(v), defaults = { maxDepth: Infinity }) {
    return (obj, keyDescriptor = true, valueDescriptor = true, source = false, d) => (
      (d = getPropertyDescriptors(obj, true, (proto, depth) => depth < (defaults.maxDepth ?? Infinity))),
      Respond(
        true,
        GetKeys(d).reduce((acc, key) => {
          /* accessors are functions, they stay here */
          const { value, get, set, ...desc } = d[key];
          let v = value || obj[key];

          if(pred(v) && isCloneable(key)) {
            const entry = [key];

            if(isFunction(v)) {
              if(valueDescriptor) v = DescribeFunction(v, source);
              else {
                v = v + '';
                if(!source) v = v.split(/\n/g)[0].replace(/\s*{$/g, '');
              }
            }

            /* a value that cannot be sent is left out, the key stays */
            entry.push(isCloneable(v) ? v : undefined, RemoveFalsish(desc));
            acc.push(entry);
          }
          return acc;
        }, []),
      )
    );
  }
}

function isCloneable(value) {
  try {
    encode(value);
    return true;
  } catch(e) {
    return false;
  }
}

function DescribeFunction(fn, source) {
  const desc = { type: 'function', length: fn.length };

  if(source) desc.source = fn + '';

  return desc;
}

function Respond(success, resultOrError) {
  const response = { success };
  if(resultOrError !== undefined) response[success ? 'result' : 'error'] = resultOrError;
  return response;
}

export class RPCServer extends Connection {
  #instances = {};

  constructor(methods, verbose, codec) {
    super(codec, verbose);

    this.log('constructor', Compact(), { codec, verbose });

    define(this, {
      methods,
    });

    RPCServer.set.add(this);
  }

  get instances() {
    return this.#instances;
  }

  cleanup() {
    if(this.#instances) for(let instance in this.#instances) delete this.#instances[instance];
  }

  processMessage(msg) {
    this.log('processMessage', msg);

    if(!('method' in msg)) return { id: msg.id, ...Respond(false, { message: `No method specified` }) };

    const { method, id, params } = msg;

    const fn = this.methods[method];
    const reply = response => ({ id, ...response });
    const failed = error => {
      this.log('ERROR', error?.message);
      return reply(Respond(false, error));
    };

    try {
      const ret = fn(...(params ?? []));

      return isThenable(ret) ? ret.then(reply, failed) : reply(ret);
    } catch(error) {
      return failed(error);
    }
  }
}

define(RPCServer.prototype, { [Symbol.toStringTag]: 'RPCServer' });

/**
 * @class This class describes a client connection.
 *
 * @class      RPCClient
 * @param      {Object} classes
 * @param      {Object} codec
 * @param      {Boolean} verbose
 *
 */
export class RPCClient extends Connection {
  #handlers = {};

  constructor(verbose, codec = codecs.json(false)) {
    super(codec, verbose);

    this.log('constructor', Compact(), { codec, verbose });

    RPCClient.set.add(this);
  }

  processMessage(msg) {
    const { id, success, result, error } = msg;

    if(!success) this.log('ERROR', error?.message + '\n' + error?.stack);
    else this.log('processMessage', Compact(), msg);

    if(id === undefined || !(id in this.#handlers)) return;

    const { resolve, reject } = this.#handlers[id];
    delete this.#handlers[id];

    if(success) resolve(result);
    else reject(error instanceof Error ? error : Object.assign(new Error(error?.message), { remoteStack: error?.stack }));
  }

  /* calls still waiting never get an answer */
  cleanup() {
    for(const id in this.#handlers) {
      this.#handlers[id].reject(new Error('connection closed'));
      delete this.#handlers[id];
    }
  }

  async call(method, ...params) {
    const message = { method, params, id: this.makeId() };

    this.log('call', Compact(), message);

    const reply = new Promise((resolve, reject) => (this.#handlers[message.id] = { resolve, reject }));

    try {
      await this.sendMessage(message);
    } catch(error) {
      delete this.#handlers[message.id];
      throw error;
    }

    return await reply;
  }
}

define(RPCClient.prototype, { [Symbol.toStringTag]: 'RPCClient' });

export class FactoryClient extends RPCClient {
  constructor(verbose, codec) {
    super(verbose, codec);
  }

  async new(className, ...params) {
    const { key: instance } = await this.call(
      'new',
      className,
      params.map(a => EncodeValue(a)),
    );

    const methodList = await this.call('methods', instance, true, false),
      propertyList = await this.call('properties', instance, true, false);

    const methods = methodList.map(([key]) => key);
    const properties = propertyList.map(([key]) => key);
    const descriptors = Object.fromEntries([...methodList, ...propertyList].map(([key, value, desc]) => [key, desc]));

    return new Proxy(
      {},
      {
        get: (target, prop) => {
          let tmp;

          if(prop == idSymbol) return instance;

          if((tmp = methods.indexOf(prop)) != -1) {
            return (...args) =>
              this.call(
                'invoke',
                instance,
                prop,
                args.map(a => EncodeValue(a)),
              );
          } else if((tmp = properties.indexOf(prop)) != -1) {
            return this.call('get', instance, prop);
          }
        },
        ownKeys: target => [...methods, ...properties],
        /* a getter, so that enumerating the keys does not fetch every value */
        getOwnPropertyDescriptor(target, prop) {
          const { writable, ...desc } = descriptors[prop] ?? {};

          return { ...desc, configurable: true, get: () => this.get(target, prop) };
        },
      },
    );
  }

  list = () => this.call('list');
  id = proxy => proxy[idSymbol];
}

/**
 * @class RPC socket
 *
 * @class      RPCSocket
 * @param      {String}   url
 * @param      {Function} service
 * @param      {Object}   classes
 * @param      {Boolean}  verbose
 *
 */
export class RPCSocket {
  constructor(url, service, verbose) {
    define(this, {
      fdlist: {},
      verbose,
      service,
      url: typeof url != 'object' ? parseURL(url) : url,
      log: verbose ? (arg, ...args) => LogMethod(getPrototypeName(this), arg, ...args) : () => {},
    });

    RPCSocket.set.add(this);
  }

  get connections() {
    return Object.values(this.fdlist);
  }

  /*  register(ctor) {
    const { classes } = this;

    if(typeof ctor == 'object' && ctor !== null) for(let name in ctor) classes[name] = ctor[name];
    else classes[ctor.name] = ctor;

    return this;
  }*/

  listen(createSocket = MakeWebSocket) {
    const { service, url } = this;
    this.log(`listen`, service, `listening on`, url);
    this.listening = true;
    this.ws = createSocket(url, this.getCallbacks(), true);

    if(createSocket !== MakeWebSocket)
      if(this.ws.then) this.ws.then(() => (this.listening = false));
      else this.listening = false;

    return this;
  }

  connect(createSocket = MakeWebSocket) {
    const { service, url } = this;
    this.log(`connect`, service, `connecting to`, url);
    this.ws = createSocket(url, this.getCallbacks(), false);
    return this;
  }

  getCallbacks(ctor = this.service) {
    let { fdlist, classes, verbose, service } = this;
    const log = verbose ? (arg, ...args) => LogMethod(Color('callbacks', 38, 5, 220), arg, ...args) : () => {};

    return {
      onConnect(socket) {
        log('onConnect', Compact(), socket);
        try {
          fdlist[socket.fd] = service;
          define(fdlist[socket.fd], { socket });
          handle(socket, 'open');
        } catch(error) {
          log('onConnect', { error });
        }
      },
      onOpen(socket) {
        log('onOpen', { socket, ctor: ctor.name });
        fdlist[socket.fd] = service;
        define(fdlist[socket.fd], { socket });
        handle(socket, 'open');
      },
      onMessage(socket, msg) {
        log('onMessage', Compact(), msg);
        handle(socket, 'message', msg);
      },
      onError(socket, error) {
        log('onError', { socket, error });
        //callHandler(instance, 'error', error);
        handle(socket, 'error', error);
        remove(socket);
      },
      onClose(socket, code, why) {
        log('onClose', { socket, code, why });
        handle(socket, 'close', code, why);
        remove(socket);
      },
      onPong(socket, data) {
        log('onPong', { socket, data });
        handle(socket, 'pong', data);
      },
    };

    function handle(sock, event, ...args) {
      let conn;
      if((conn = fdlist[sock.fd])) callHandler(conn, event, ...args);
      else if(sock) throw new Error(`No connection for fd #${sock.fd}!`);
      else throw new Error(`No socket!`);

      return { then: fn => (fn(sock.fd), obj) };
    }

    function remove(sock) {
      const { fd } = sock;
      delete fdlist[fd];
    }
  }
}

for(let ctor of [RPCSocket, Connection, RPCClient, RPCServer]) {
  let set = new Set();
  define(ctor, {
    set,
    get list() {
      return [...set];
    },
    get last() {
      return this.list.last;
    },
  });
}
define(RPCSocket.prototype, { [Symbol.toStringTag]: 'RPCSocket' });

if(!isFunction(globalThis.WebSocket)) globalThis.WebSocket = function WebSocket() {};

function MakeWebSocket(url, callbacks) {
  let ws;
  try {
    ws = new WebSocket(url + '');
  } catch(error) {
    callbacks.onError(ws, error);
    return null;
  }
  ws.onconnect = () => callbacks.onConnect(ws);
  ws.onopen = () => callbacks.onOpen(ws);
  ws.onerror = error => callbacks.onError(ws, error);
  ws.onmessage = msg => callbacks.onMessage(ws, msg);
  ws.onpong = pong => callbacks.onPong(ws, pong);
  ws.onclose = reason => callbacks.onClose(ws, reason);

  return ws;
}

function hasHandler(obj, eventName) {
  if(isObject(obj)) {
    const handler = obj['on' + eventName];

    if(isFunction(handler)) return handler;
  }
}

function callHandler(obj, eventName, ...args) {
  const fn = hasHandler(obj, eventName);
  if(fn) return fn.call(obj, ...args);
}

export function parseURL(urlOrPort) {
  let protocol, host, port;

  if(!isNaN(+urlOrPort)) {
    [protocol, host, port] = ['ws', '0.0.0.0', urlOrPort];
  } else {
    [protocol = 'ws', host, port = 80] = [.../(.*:\/\/|)([^:/]*)(:[0-9]+|).*/.exec(urlOrPort)].slice(1);
    if(typeof port == 'string') port = port.slice(1);
  }

  port = +port;

  if(protocol) {
    protocol = protocol.slice(0, -3);
    if(protocol.startsWith('http')) protocol = protocol.replace('http', 'ws');
  } else {
    protocol = 'ws';
  }

  return define(
    {
      protocol,
      host,
      port,
    },
    {
      toString() {
        const { protocol, host, port } = this;
        return `${protocol || 'ws'}://${host}:${port}`;
      },
    },
  );
}

export function GetProperties(arg, method = Object.getOwnPropertyNames, pred = (proto, depth) => proto !== Object.prototype, propPred = (prop, obj, proto, depth) => true) {
  const set = new Set();
  let obj = arg,
    depth = 0;

  do {
    if(pred(obj, depth)) for(let prop of method(obj, depth)) if (propPred(prop, arg, obj, depth)) set.add(prop);

    const proto = Object.getPrototypeOf(obj);

    if(proto === obj) break;

    obj = proto;
    ++depth;
  } while(typeof obj == 'object' && obj != null);

  return [...set];
}

export function GetKeys(obj, pred = (proto, depth) => proto !== Object.prototype, propPred = (prop, obj, proto, depth) => true) {
  let keys = new Set();

  for(let key of GetProperties(obj, Object.getOwnPropertyNames, pred, propPred)) keys.add(key);
  for(let key of GetProperties(obj, Object.getOwnPropertySymbols, pred, propPred)) keys.add(key);

  return [...keys];
}

function getPropertyDescriptors(obj, merge = true, pred = (proto, depth) => true) {
  let a = [],
    depth = 0,
    desc,
    ok;

  do {
    desc = Object.getOwnPropertyDescriptors(obj);

    try {
      ok = pred(obj, depth);
    } catch(e) {}

    if(ok) a.push(desc);

    const proto = Object.getPrototypeOf(obj);

    if(proto === obj) break;

    obj = proto;
    ++depth;
  } while(typeof obj == 'object' && obj != null);

  if(merge) {
    const result = {};

    for(let desc of a) for (let prop of GetKeys(desc)) if(!(prop in result)) result[prop] = desc[prop];

    return result;
  }

  return a;
}

function define(obj, ...args) {
  const propdesc = {};

  for(let props of args) {
    let desc = Object.getOwnPropertyDescriptors(props);

    for(let prop of GetKeys(desc)) {
      propdesc[prop] = { ...desc[prop], enumerable: false, configurable: true };

      if('value' in propdesc[prop]) propdesc[prop].writable = true;
    }
  }

  Object.defineProperties(obj, propdesc);
  return obj;
}

/*export function weakDefine(obj, ...args) {
  const propdesc = {};

  for(let props of args) {
    const desc = Object.getOwnPropertyDescriptors(props);

    for(let prop of GetKeys(desc)) {
      if(prop in obj) continue;

      propdesc[prop] = { ...desc[prop], enumerable: false, configurable: true };

      if('value' in propdesc[prop]) propdesc[prop].writable = true;
    }
  }

  Object.defineProperties(obj, propdesc);
  return obj;
}*/

function DeserializeKeys(e) {
  if(Array.isArray(e)) return e.map(([k]) => k);
  throw new Error(`DeserializeKeys e=${e}`);
}

function DeserializeObject(e) {
  if(Array.isArray(e)) return Object.fromEntries(e);
  throw new Error(`DeserializeObject e=${e}`);
}

function ForwardMethods(e, ret = {}, thisObj) {
  const keys = DeserializeKeys(e);

  for(let key of keys) ret[key] = MakeCommandFunction(key, o => o.connection, thisObj);

  return ret;
}

function RemoveFalsish(obj) {
  let ret = {};
  for(let prop in obj) if(obj[prop]) ret[prop] = obj[prop];

  return ret;
}

/*function ForwardObject(e, thisObj) {
  const obj = ForwardMethods(e, {}, thisObj);

  Log(`ForwardObject`, { e, obj, thisObj });

  return obj;
}*/

function MakeCommandFunction(cmd, getConnection, thisObj, t) {
  const pfx = [`RESPONSE to`, typeof cmd == 'symbol' ? cmd : `"${cmd}"`];

  t ??= { methods: ForwardMethods, properties: DeserializeObject, symbols: DeserializeSymbols };

  if(!isFunction(getConnection)) getConnection = obj => (typeof obj == 'object' && obj != null && 'connection' in obj && obj.connection) || obj;

  // Log('MakeCommandFunction', { cmd, getConnection, thisObj });

  return function(params = {}) {
    const client = getConnection(this);
    //Log('MakeCommandFunction', { client });
    let r = client.sendCommand(cmd, params);
    this.log(`RESPONSE to '${cmd}'`, r);
    if(t[cmd]) r = t[cmd](r);
    return r;
  };

  return async function(params = {}) {
    const client = getConnection(this);
    await client.sendCommand(cmd, params);
    let r = await client.waitFor('response');
    if(t[cmd]) r = t[cmd](r);
    this.log(`RESPONSE to '${cmd}'`, r);
    return r;
  };
}

/* a single value in the wire format, a list */
export function SerializeValue(value) {
  return encode(value);
}

export function DeserializeSymbols(names) {
  return names.map(n => n.replace(/Symbol\./, '')).map(n => Symbol[n]);
}

export function DeserializeValue(list) {
  return decode(list);
}

export const RPCConnect =
  (url, verbosity = 1) =>
  (createSocket = MakeWebSocket) =>
    new RPCSocket(url, RPCClient, verbosity).connect(createSocket);

export const RPCListen =
  (url, verbosity = 1) =>
  (createSocket = MakeWebSocket) =>
    new RPCSocket(url, RPCServer, verbosity).listen(createSocket);
