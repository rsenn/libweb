/* rpc.js — layered remote procedure calls
 *
 *   layer 0: JSON-RPC 1.0 / 2.0 message protocol, transport-agnostic
 *     Connection    framing + codec + lifecycle; plug in a WebSocket via
 *                   `socket`, any fd-like via `send`/`fd`
 *     RPCServer     2.0: {"jsonrpc":"2.0","method","params","id"}  ->
 *                        {"jsonrpc":"2.0","result":…, "id"}  or
 *                        {"jsonrpc":"2.0","error":{"code","message",…}, "id"}
 *                   1.0: {"method","params","id"}  ->
 *                        {"result":…,"error":null,"id"}  or
 *                        {"result":null,"error":{"code","message",…},"id"}
 *     RPCClient     call() -> Promise, notify() -> fire-and-forget
 *
 *   layer 1: object factory, speaks JSON-RPC 1.0 / 2.0 through layer 0
 *     FactoryEndpoint  method table for RPCServer
 *                      (new/list/delete/invoke/keys/names/symbols/
 *                       properties/methods/get/set)
 *     FactoryClient    RPCClient subclass, returns a Proxy per remote object
 *
 * Both layers push their plain messages through structured-data.js
 * encode()/decode(), so any value the registry understands — Map, Set,
 * Date, RegExp, BigInt, boxed primitives, Error, cycles, registered
 * classes — travels even over a plain-JSON codec.
 */
import { decode, deserializeSymbol, encode, register, serializeSymbol } from "./structured-data.js";

export { register, serializeSymbol, deserializeSymbol };

const IdSequencer = (start = 0, typedArr = Uint32Array, a) => ((a = new typedArr([start])), () => a[0]++);
const StringLength = str => str.replace(/\x1b\[[^m]*m/g, "").length;
const PadEnd = (str, n, ch = " ") => str + ch.repeat(Math.max(0, n - StringLength(str)));
const Color = (str, ...args) => `\x1b[${args.join(";")}m${str}\x1b[0m`;
const IsUpper = s => s.toUpperCase(s) == s;
const Log = (...args) => console.log(...args);
const LogMethod = (className, method, ...args) =>
  Log(
    PadEnd(
      className + Color(".", 1, 36) + Color(method, ...(method == "constructor" ? [38, 5, 165] : method.startsWith("on") && method.length > 2 ? [38, 5, IsUpper(method[2]) ? 40 : 45] : [38, 5, 208])),
      25,
    ),
    ...args,
  );

const Compact = console.config ? () => console.config({ compact: true }) : () => "";
const idSymbol = Symbol.for("rpcid");

function isObject(value) {
  return typeof value == "object" && value != null;
}

function isFunction(value) {
  return typeof value == "function";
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
    return "onmessage" in instance;
  }

  /** @abstract */
  onmessage(msg) {
    throw new Error(`MessageReceiver.onmessage unimplemented`);
  }
}

/** @interface MessageTransmitter */
export class MessageTransmitter {
  static [Symbol.hasInstance](instance) {
    return isFunction(instance?.sendMessage);
  }

  /** @abstract */
  sendMessage() {
    throw new Error(`MessageTransmitter.sendMessage unimplemented`);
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

/* ---- layer 0: JSON-RPC 1.0 / 2.0 ------------------------------------------- */

export const RPCVersion = "2.0";
export const RPCVersion1 = "1.0";

/* standard JSON-RPC 2.0 error codes (the -32000…-32099 range stays reserved
 * for the application) */
export const RPC_PARSE_ERROR = -32700;
export const RPC_INVALID_REQUEST = -32600;
export const RPC_METHOD_NOT_FOUND = -32601;
export const RPC_INVALID_PARAMS = -32602;
export const RPC_INTERNAL_ERROR = -32603;
export const RPC_SERVER_ERROR_BASE = -32000; /* to -32099 */

/** an error with a JSON-RPC error code; throw it from a server method to
 * control the code the peer receives */
export class JsonRpcError extends Error {
  constructor(code = RPC_INTERNAL_ERROR, message = "Internal error", data) {
    super(message);
    define(this, { code, ...(data === undefined ? {} : { data }), name: "JsonRpcError" });
  }

  toJSON() {
    const { code, message, data } = this;
    return { code, message, ...(data === undefined ? {} : { data }) };
  }
}

export const MakeRpcRequest = (method, params = [], id, version = RPCVersion) =>
  version === RPCVersion1
    ? {
        method,
        params,
        id: id === undefined ? null : id,
      }
    : {
        jsonrpc: version,
        method,
        params,
        ...(id === undefined ? {} : { id }),
      };

/* a successful response; a missing result becomes null per spec */
export const MakeRpcResult = (id, result, version = RPCVersion) =>
  version === RPCVersion1
    ? { result: result === undefined ? null : result, error: null, id: id ?? null }
    : { jsonrpc: version, id, result: result === undefined ? null : result };

export const MakeRpcError = (id, code, message, data, version = RPCVersion) => {
  const error = { code, message, ...(data === undefined ? {} : { data }) };
  return version === RPCVersion1
    ? { result: null, error, id: id ?? null }
    : { jsonrpc: version, id: id ?? null, error };
};

export const codecs = {
  none() {
    return {
      name: "none",
      encode: v => v,
      decode: v => v,
    };
  },
  json(verbose = false) {
    return {
      name: "json",
      encode: v => JSON.stringify(v, ...(verbose ? [null, 2] : [])),
      decode: v => JSON.parse(v),
    };
  },
  async bjson() {
    const { write, read } = await import("bjson");

    return { name: "bjson", encode: v => write(v), decode: v => read(v) };
  },
  async js(verbose = false) {
    const { inspect } = await import("inspect");

    return {
      name: "js",
      encode: v => inspect(v, { colors: false, compact: verbose ? false : -2, reparseable: true }),
      decode: v => eval(`(${v})`),
    };
  },
};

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

register(InstanceRef, "rpc.instance");

export function EncodeValue(arg) {
  if(isObject(arg)) {
    if(arg[idSymbol] !== undefined) return new InstanceRef(arg[idSymbol]);
    if(getPrototypeName(arg) == "RPCObject") return new InstanceRef(arg.instance);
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
 * @param      {String}   version  "2.0" (default) or "1.0"
 *
 */
export class Connection {
  static fromSocket = new WeakMap();

  constructor(codec, verbose, version = RPCVersion) {
    codec ??= "json";

    define(this, {
      makeId: IdSequencer(0),
      exception: null,
      version,
      log: verbose ? (arg, ...args) => LogMethod(getPrototypeName(this), arg, ...args) : () => {},
    });

    define(this, typeof codec == "string" && codecs[codec] ? { codecName: codec, codec: codecs[codec]() } : {});
    define(this, typeof codec == "object" && codec.name ? { codecName: codec.name, codec } : {});

    (this.constructor ?? Connection).set.add(this);
  }

  error(message) {
    this.log(`ERROR: ${message}`);
    this.exception = new Error(message);
    this.log("error(", message, ")");
    /* a browser WebSocket takes only 1000 or 3000-4999 and 123 bytes */
    this.close(4002, message.replace(/[^\x20-\x7e]/g, "?").slice(0, 123));
    return this.exception;
  }

  close(status = 1000, reason = "closed") {
    this.log("close(", status, reason, ")");
    this.socket?.close(status, reason);
    delete this.fd;
    this.connected = false;
  }

  onmessage(msg) {
    const { codec } = this;

    if(!msg) return;
    if(typeof msg == "string" && msg.trim() == "") return;
    let data;

    try {
      data = decode(codec.decode((msg && msg.data) || msg));
    } catch(err) {
      this.error(`cannot decode message: ${err.message}`);
      /* per JSON-RPC 2.0 a parse error is reported with a null id */
      try {
        this.sendMessage(MakeRpcError(null, RPC_PARSE_ERROR, err.message, undefined, this.version));
      } catch {}
      this.cleanup?.();
      return;
    }

    let response = this.processMessage(data);
    //this.log('onmessage', response);

    if(isThenable(response)) {
      response.then(
        r => Promise.resolve(this.sendReply(r)).catch(err => this.log("ERROR", "sendReply:", err?.message ?? err)),
        err => {
          const id = isObject(data) ? data.id : null;
          if(id !== undefined) {
            const ver = isObject(data) && data.jsonrpc === undefined && this.version === RPCVersion1 ? RPCVersion1 : this.version;
            this.sendReply(MakeRpcError(id, err?.code ?? RPC_INTERNAL_ERROR, err?.message ?? String(err), undefined, ver));
          }
        },
      );
    } else if(response !== undefined) {
      this.sendReply(response);
    }
  }

  /* a result that cannot be encoded is answered with the error */
  sendReply(reply) {
    const failed = error => {
      if(!isObject(reply) || reply.id === undefined) throw error;

      const ver = reply.jsonrpc === undefined ? RPCVersion1 : reply.jsonrpc;
      return this.sendMessage(MakeRpcError(reply.id, error?.code ?? RPC_INTERNAL_ERROR, error?.message ?? String(error), error?.stack ? { stack: error.stack } : undefined, ver));
    };

    try {
      return this.sendMessage(reply);
    } catch(error) {
      return failed(error);
    }
  }

  processMessage(data) {
    this.log("processMessage", { data });
    throw new Error("Virtual method");
  }

  onopen() {
    this.log("onopen", Compact(), this.socket);
  }

  onconnect() {
    this.log("onconnect", Compact(), this.socket);
  }

  onpong(data) {
    this.log("onpong", Compact(), data);
  }

  onerror(error) {
    this.log("onerror", error ? ` (${error})` : "");
    this.connected = false;
    this.cleanup();
  }

  onclose(code, why) {
    this.log("onclose", code, why ? ` (${why})` : "");
    this.connected = false;
    this.cleanup();
  }

  sendMessage(obj) {
    this.log("sendMessage", Compact(), obj);

    /* these carry ArrayBuffers as they are, the others need base64 */
    const binary = this.codecName == "none" || this.codecName == "bjson";
    const msg = this.codec.encode(encode(obj, { binary }));

    if(this.send) return this.send(msg);
    else if(this.socket) return this.socket.send(msg);
  }
}

define(Connection.prototype, { [Symbol.toStringTag]: "RPCConnection" });
define(Connection, { codecs });

Connection.list = [];

/**
 * @class RPCServer — the JSON-RPC 1.0 / 2.0 endpoint.
 *
 * Dispatches requests from a `methods` table: a function per method name,
 * called with the request params. A method returns its result (or a
 * Promise of it) or throws; layer-1 methods may also answer in the legacy
 * Respond() shape `{success, result?, error?}`.
 *
 * @param      {Object}   methods
 * @param      {Boolean}  verbose
 * @param      {Object}   codec
 * @param      {String}   version  "2.0" (default) or "1.0"
 */
export class RPCServer extends Connection {
  #instances = {};

  constructor(methods, verbose, codec, version = RPCVersion) {
    super(codec, verbose, version);

    this.log("constructor", Compact(), { codec, verbose, version });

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
    this.log("processMessage", msg);

    if(!isObject(msg)) return MakeRpcError(null, RPC_INVALID_REQUEST, "request must be an object", undefined, this.version);

    const isV1 = msg.jsonrpc === undefined && "method" in msg;
    const reqVersion = isV1 ? RPCVersion1 : msg.jsonrpc;

    if(!isV1 && msg.jsonrpc !== RPCVersion)
      return MakeRpcError(msg.id, RPC_INVALID_REQUEST, `missing or wrong "jsonrpc" version: ${String(msg.jsonrpc)}`, undefined, this.version);
    if(typeof msg.method != "string")
      return MakeRpcError(msg.id, RPC_INVALID_REQUEST, '"method" must be a string', undefined, reqVersion);

    const { method, id } = msg;
    const params = msg.params ?? [];

    /* inherited Object.prototype names are no methods */
    const fn = method in Object.prototype && !Object.hasOwn(this.methods, method) ? undefined : this.methods[method];

    /* notifications: v1.0 uses id === null, v2.0 omits id */
    const isNotification = isV1 ? id === null || id === undefined : id === undefined;

    if(isNotification) {
      const ignored = error => this.log("ERROR", error?.message);

      if(isFunction(fn) && Array.isArray(params))
        try {
          const ret = fn(...params);
          if(isThenable(ret)) ret.then(undefined, ignored);
        } catch(error) {
          ignored(error);
        }

      return undefined;
    }

    if(!Array.isArray(params)) return MakeRpcError(id, RPC_INVALID_PARAMS, '"params" must be an array', undefined, reqVersion);
    if(!isFunction(fn)) return MakeRpcError(id, RPC_METHOD_NOT_FOUND, `method not found: ${method}`, undefined, reqVersion);

    const succeeded = result => {
      /* layer-1 compat: methods may answer in the legacy Respond() shape */
      if(isObject(result) && typeof result.success == "boolean") {
        const { success, result: value, error } = result;

        return success
          ? MakeRpcResult(id, value, reqVersion)
          : MakeRpcError(id, error?.code ?? RPC_INTERNAL_ERROR, error?.message ?? "error", error?.stack ? { stack: error.stack } : undefined, reqVersion);
      }

      return MakeRpcResult(id, result, reqVersion);
    };
    const failed = error =>
      MakeRpcError(id, error?.code ?? RPC_INTERNAL_ERROR, error?.message ?? String(error), error?.stack ? { stack: error.stack } : undefined, reqVersion);

    try {
      const ret = fn(...params);

      return isThenable(ret) ? ret.then(succeeded, failed) : succeeded(ret);
    } catch(error) {
      return failed(error);
    }
  }
}

define(RPCServer.prototype, { [Symbol.toStringTag]: "RPCServer" });

/**
 * @class RPCClient — the JSON-RPC 1.0 / 2.0 caller.
 *
 * @param      {Boolean}  verbose
 * @param      {Object}   codec
 * @param      {String}   version  "2.0" (default) or "1.0"
 */
export class RPCClient extends Connection {
  #handlers = {};

  constructor(verbose, codec = codecs.json(false), version = RPCVersion) {
    super(codec, verbose, version);

    this.log("constructor", Compact(), { codec, verbose, version });

    RPCClient.set.add(this);
  }

  processMessage(msg) {
    if(!isObject(msg)) return this.log("ERROR", "malformed reply");

    const { id } = msg;

    /* legacy pre-2.0 shape: {id, success, result?, error?} */
    const legacy = msg.jsonrpc === undefined && typeof msg.success == "boolean";
    /* JSON-RPC 1.0 reply: {result, error, id} with no jsonrpc field */
    const isV1 = !legacy && msg.jsonrpc === undefined && ("result" in msg || "error" in msg);

    if(!legacy && !isV1 && msg.jsonrpc !== RPCVersion)
      return this.log("ERROR", `wrong "jsonrpc" version: ${String(msg.jsonrpc)}`);

    if(id === undefined || id === null || !(id in this.#handlers)) {
      /* a server-initiated notification, or a reply we already gave up on */
      return callHandler(this, "notification", msg);
    }

    const { resolve, reject } = this.#handlers[id];
    delete this.#handlers[id];

    if(legacy) {
      const { success, result, error } = msg;

      if(success) resolve(result);
      else reject(error instanceof Error ? error : Object.assign(new Error(error?.message), { remoteStack: error?.stack }));
      return;
    }

    if("error" in msg && msg.error != null) {
      const { code, message, data } = isObject(msg.error) ? msg.error : { code: RPC_INTERNAL_ERROR, message: String(msg.error) };

      reject(Object.assign(new JsonRpcError(code, message, data), { remoteStack: data?.stack }));
    } else {
      resolve(msg.result);
    }
  }

  /* calls still waiting never get an answer */
  cleanup() {
    for(const id in this.#handlers) {
      this.#handlers[id].reject(new Error("connection closed"));
      delete this.#handlers[id];
    }
  }

  async call(method, ...params) {
    const message = MakeRpcRequest(method, params, this.makeId(), this.version);

    this.log("call", Compact(), message);

    const reply = new Promise((resolve, reject) => (this.#handlers[message.id] = { resolve, reject }));

    try {
      await this.sendMessage(message);
    } catch(error) {
      delete this.#handlers[message.id];
      throw error;
    }

    return await reply;
  }

  /** a notification: fire-and-forget, the peer never replies */
  notify(method, ...params) {
    const message = MakeRpcRequest(method, params, undefined, this.version);

    this.log("notify", Compact(), message);

    return this.sendMessage(message);
  }
}

define(RPCClient.prototype, { [Symbol.toStringTag]: "RPCClient" });

/* ---- layer 1: object factory ------------------------------------------------- */

/**
 * @class FactoryEndpoint — a method table for RPCServer, one JSON-RPC
 * method per object operation. Remote object references travel as
 * registered InstanceRef values through structured-data.
 *
 * @param      {Object}   classes    class registry, name -> constructor
 * @param      {Boolean}  verbose
 * @param      {Object}   instances  live instances, key -> object
 */
export function FactoryEndpoint(classes, verbose, instances = {}) {
  const makeId = IdSequencer(0);

  const log = verbose ? (...args) => LogMethod("FactoryEndpoint", ...args) : () => {};

  return {
    new(name, args = []) {
      let obj, ret, instance;

      try {
        obj = new classes[name](...args.map(a => DecodeValue(a, instances)));
        instance = makeId();
        instances[instance] = obj;
      } catch({ message, stack }) {
        return Respond(false, { code: RPC_INVALID_PARAMS, message, stack });
      }
      log("new", Compact(), { name, args, instance });

      return Respond(true, { type: "instance", key: instance });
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
      Respond(true, GetProperties(obj, enumerable ? obj => ("keys" in obj && isFunction(obj.keys) ? [...obj.keys()] : Object.keys(obj)) : obj => Object.getOwnPropertyNames(obj))),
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
    set: instance((obj, property, value) => Respond(true, (obj[property] = DecodeValue(value, instances)))),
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
                v = v + "";
                if(!source) v = v.split(/\n/g)[0].replace(/\s*{$/g, "");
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

/**
 * @class FactoryClient — creates remote objects and returns a Proxy for
 * each. Method calls and property access become JSON-RPC calls; arbitrary
 * values travel through structured-data.
 *
 * @param      {Boolean}  verbose
 * @param      {Object}   codec
 * @param      {String}   version  "2.0" (default) or "1.0"
 */
export class FactoryClient extends RPCClient {
  constructor(verbose, codec, version = RPCVersion) {
    super(verbose, codec, version);
  }

  async new(className, ...params) {
    const { key: instance } = await this.call(
      "new",
      className,
      params.map(a => EncodeValue(a)),
    );

    const methodList = await this.call("methods", instance, true, false),
      propertyList = await this.call("properties", instance, true, false);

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
                "invoke",
                instance,
                prop,
                args.map(a => EncodeValue(a)),
              );
          } else if((tmp = properties.indexOf(prop)) != -1) {
            return this.call("get", instance, prop);
          }
        },
        ownKeys: () => [...new Set([...methods, ...properties])],
        set: (target, prop, value) => {
          if(properties.indexOf(prop) == -1) return false;
          this.call("set", instance, prop, EncodeValue(value)).catch(err => this.log("ERROR", "set failed:", prop, err?.message ?? err));
          return true;
        },
        /* a getter for properties, so enumerating the keys does not fetch
         * every value; methods come back as functions through get() */
        getOwnPropertyDescriptor: (target, prop) => {
          const { writable, ...desc } = descriptors[prop] ?? {};

          if(methods.indexOf(prop) != -1) return { ...desc, enumerable: true, configurable: true, writable: false };

          return { ...desc, enumerable: true, configurable: true, get: () => this.call("get", instance, prop) };
        },
      },
    );
  }

  list = () => this.call("list");
  id = proxy => proxy[idSymbol];
}

/**
 * @class RPC socket — wires Connection endpoints to a WebSocket-like
 * transport. `service` may be:
 *   - a Connection instance, shared by every socket (as before), or
 *   - a Connection subclass, instantiated per socket with `...args`, or
 *   - a factory function returning a Connection per socket
 *
 * @class      RPCSocket
 * @param      {String}   url
 * @param      {Function} service
 * @param      {Boolean}  verbose
 * @param      {...*}     args    passed to the service constructor/factory
 */
export class RPCSocket {
  constructor(url, service, verbose, ...args) {
    define(this, {
      fdlist: {},
      verbose,
      service,
      args,
      url: typeof url != "object" ? parseURL(url) : url,
      log: verbose ? (arg, ...args) => LogMethod(getPrototypeName(this), arg, ...args) : () => {},
    });

    RPCSocket.set.add(this);
  }

  get connections() {
    return Object.values(this.fdlist);
  }

  /* one Connection per accepted/connected socket */
  #resolveService() {
    const { service, args } = this;

    if(typeof service == "function") {
      if(service.prototype instanceof Connection) return new service(...args);

      const conn = service(...args);
      if(isObject(conn)) return conn;

      throw new TypeError("RPCSocket: service must be a Connection instance, subclass or factory");
    }

    return service;
  }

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

  getCallbacks() {
    let { fdlist, verbose, service } = this;
    const log = verbose ? (arg, ...args) => LogMethod(Color("callbacks", 38, 5, 220), arg, ...args) : () => {};

    return {
      onConnect: socket => {
        log("onConnect", Compact(), socket);
        try {
          fdlist[socket.fd] ??= this.#resolveService();
          define(fdlist[socket.fd], { socket });
          handle(socket, "open");
        } catch(error) {
          log("onConnect", { error });
        }
      },
      onOpen: socket => {
        log("onOpen", { socket });
        fdlist[socket.fd] ??= this.#resolveService();
        define(fdlist[socket.fd], { socket });
        handle(socket, "open");
      },
      onMessage: (socket, msg) => {
        log("onMessage", Compact(), msg);
        handle(socket, "message", msg);
      },
      onError: (socket, error) => {
        log("onError", { socket, error });
        handle(socket, "error", error);
        remove(socket);
      },
      onClose: (socket, code, why) => {
        log("onClose", { socket, code, why });
        handle(socket, "close", code, why);
        remove(socket);
      },
      onPong: (socket, data) => {
        log("onPong", { socket, data });
        handle(socket, "pong", data);
      },
    };

    function handle(sock, event, ...args) {
      const conn = sock ? fdlist[sock.fd] : undefined;
      if(conn) return callHandler(conn, event, ...args);
      if(event === "close" || event === "error") return undefined;
      if(sock) throw new Error(`No connection for fd #${sock.fd}!`);
      throw new Error(`No socket!`);
    }

    /* a connection made for this socket leaves the global lists with it */
    function remove(sock) {
      const { fd } = sock;
      const conn = fdlist[fd];

      if(conn && conn !== service) for(let ctor of [Connection, RPCClient, RPCServer, conn.constructor]) ctor.set?.delete(conn);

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
      const arr = this.list;
      return arr[arr.length - 1];
    },
  });
}
define(RPCSocket.prototype, { [Symbol.toStringTag]: "RPCSocket" });

if(!isFunction(globalThis.WebSocket)) globalThis.WebSocket = function WebSocket() {};

function MakeWebSocket(url, callbacks) {
  let ws;
  try {
    ws = new WebSocket(url + "");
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
    const handler = obj["on" + eventName];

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
    [protocol, host, port] = ["ws", "0.0.0.0", urlOrPort];
  } else {
    [protocol = "ws", host, port = 80] = [.../(.*:\/\/|)([^:/]*)(:[0-9]+|).*/.exec(urlOrPort)].slice(1);
    if(typeof port == "string") port = port.slice(1);
  }

  port = +port;

  if(protocol) {
    protocol = protocol.slice(0, -3);
    if(protocol.startsWith("http")) protocol = protocol.replace("http", "ws");
  } else {
    protocol = "ws";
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
        return `${protocol || "ws"}://${host}:${port}`;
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
  } while(typeof obj == "object" && obj != null);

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
  } while(typeof obj == "object" && obj != null);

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

      if("value" in propdesc[prop]) propdesc[prop].writable = true;
    }
  }

  Object.defineProperties(obj, propdesc);
  return obj;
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
  const desc = { type: "function", length: fn.length };

  if(source) desc.source = fn + "";

  return desc;
}

function Respond(success, resultOrError) {
  const response = { success };
  if(resultOrError !== undefined) response[success ? "result" : "error"] = resultOrError;
  return response;
}

function RemoveFalsish(obj) {
  let ret = {};
  for(let prop in obj) if(obj[prop]) ret[prop] = obj[prop];

  return ret;
}

/* a single value in the wire format, a list */
export function SerializeValue(value) {
  return encode(value);
}

export function DeserializeSymbols(names) {
  return names.map(n => n.replace(/Symbol\./, "")).map(n => Symbol[n]);
}

export function DeserializeValue(list) {
  return decode(list);
}

export const RPCConnect =
  (url, verbosity = 1, version = RPCVersion) =>
  (createSocket = MakeWebSocket) =>
    new RPCSocket(url, RPCClient, verbosity, verbosity, undefined, version).connect(createSocket);

/* layer-1 server: `methods` is a FactoryEndpoint()-style table (or the
 * result of FactoryEndpoint(classes, verbose)) */
export const RPCListen =
  (url, methods, verbosity = 1, version = RPCVersion) =>
  (createSocket = MakeWebSocket) =>
    new RPCSocket(url, RPCServer, verbosity, methods, verbosity, undefined, version).listen(createSocket);