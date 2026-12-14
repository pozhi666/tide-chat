# 通话传输层：mesh 与 SFU 的接口约定

Tide 的通话默认走 **mesh**：浏览器之间直接建 PeerConnection，服务端只转发 SDP 和 ICE，
不碰媒体。好处是不用媒体服务器、部署简单；代价是每个人的上行要发 N-1 份，6 人以上
家用宽带上行扛不住。

如果要上 SFU（LiveKit、mediasoup、Janus 之类），**不需要改信令格式和前端**，
只要实现 `server/rtc-transport.js` 里的同一套接口，然后把 `RTC_TRANSPORT` 改成实现名。

## 接口

一个传输层实现是一个对象，字段：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | string | 唯一标识，和 `RTC_TRANSPORT` 取值一致 |
| `name` | string | 给人看的名字，`/api/rtc-config` 会返回给前端 |
| `serverMedia` | boolean | 媒体是否经过服务端 |
| `maxParticipants()` | () => number | 这个传输层能容纳的人数上限，信令层用它拦超员 |
| `describe()` | () => object | 返回给前端的元信息（至少含 id/name/serverMedia/maxParticipants） |
| `joinInfo()` | (call, user) => object | 加入通话时下发的接入信息。mesh 返回 `{mode:'mesh'}`；SFU 应返回 SFU 地址与短期 token |
| `route(fromUserId, payload, participants)` | => {kind, to, participants} | 信令路由方式。mesh 精确送到对端（`kind:'peer'`），SFU 一般广播（`kind:'broadcast'`） |

现有的两个实现：

- `mesh`：默认，`CALL_MAX_PARTICIPANTS`（默认 6）控制上限
- `sfu`：占位实现。没配 `RTC_SFU_URL` 时 `joinInfo()` 会抛 `sfu_not_configured`，
  信令层把错误回给客户端，**不会假装能用**。上限由 `CALL_SFU_MAX_PARTICIPANTS`（默认 50）控制

## 接入 LiveKit 的最小步骤

1. 起一个 LiveKit Server，拿到 `ws://` 地址、API Key/Secret
2. 在 `server/rtc-transport.js` 里注册新实现（或改造现有的 `sfu`）：

```js
register('sfu', {
  ...,
  joinInfo(call, user) {
    // 用 API Key/Secret 签发一个短期 JWT，房间名用 `tide-${call.roomId}`
    const token = signLiveKitToken({ room: `tide-${call.roomId}`, identity: String(user.id), ttl: 600 });
    return { mode: 'sfu', url: config.rtc.sfuUrl, token };
  },
});
```

3. 前端 `public/js/call.js` 里，`onJoined` 收到 `transport.serverMedia === true` 时
   改为连接 SFU（`livekit-client` 的 `Room.connect`），不再对每个成员 `callUser`
4. `route()` 返回 `broadcast` 后，信令只用来通知成员列表变化，SDP 交换交给 SFU

## 还没做的部分

- 没有真实接入过任何 SFU，也没有对应的自动化测试（沙箱里没有媒体服务器）
- 自适应码率目前只作用于 mesh 的 `RTCRtpSender.setParameters`；
  接 SFU 后应改成调用 SFU 的远端流订阅参数
- 带宽探测用的是 `candidate-pair.availableOutgoingBitrate`，只在部分浏览器上可用，
  拿不到时退回按 RTT/丢包估算


## 已经落地的适配层（v1.6.0）

`server/sfu-client.js` 是一份可以直接对接的最小客户端，按上面两个接口说话：

| 动作 | 请求 | 期望应答 |
| --- | --- | --- |
| 建房间 | `POST {RTC_SFU_URL}/rooms` `{ "name": "tide-<roomId>" }` | 200/201，或 409（已存在也算成功） |
| 签凭证 | `POST {RTC_SFU_URL}/token` `{ room, identity, name, ttl, canPublish }` | 200 `{ token, url?, room? }`，token 至少 8 个字符 |
| 鉴权 | 两个请求都带 `Authorization: Bearer {RTC_SFU_TOKEN}`（配了才带） | 401/403 视为服务端凭证被拒 |

行为约定：

- 建房间做了进程内缓存，同一间聊天室只会请求一次；`resetCache()` 供测试用
- 错误码统一映射：连不上 → `sfu_unavailable`，超时 → `sfu_timeout`（`RTC_SFU_TIMEOUT_MS`，默认 4000），
  5xx → `sfu_unavailable`，401/403 → `sfu_unauthorized`，应答里没 token → `sfu_bad_response`，
  没配地址 → `sfu_not_configured`
- 信令层：`call:join` 在 `serverMedia: true` 的传输层上会先要凭证，失败就把刚加进来的参与者撤掉并回
  `error`（带上面的 code），不会留下幽灵参与者；成功时 `call:joined` 多一个 `sfu` 字段
  `{ mode, serverMedia, token, url, room, identity, expiresAt }`

### 验证方式（照实说）

沙箱里起不了真的 LiveKit / mediasoup（GitHub 被代理拦，下载不到二进制，也没有 Docker），
所以 `test/sfu-contract-test.js` 起一个按上面契约应答的**假媒体服务器**，跑 20 项断言：
请求字段、房间缓存、identity/ttl/canPublish、Authorization 头、四种错误映射、超时上限，
以及走真实信令的 `call:join` —— 带凭证、人数上限按 `CALL_SFU_MAX_PARTICIPANTS` 生效、
签不出凭证时回错误且不残留参与者。

也就是说：**接口契约与错误处理真的测了，真实媒体服务器的音视频转发没测**。
接 LiveKit 时还需要一个几行的网关（LiveKit 自己的 JWT 用 API Key/Secret 签，字段语义与本契约一致），
以及前端在 `transport.serverMedia === true` 时改用 SFU 地址连接——这部分仍是 TODO。
