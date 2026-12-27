// 本地转写服务的纯逻辑：Origin/Bearer 校验辅助、boundary 提取、multipart 解析、并发信号量。
import assert from "node:assert/strict";
import test from "node:test";

import { BusyError, ClosedError, Semaphore, authorized, extractBoundary, parseMultipartBody } from "../plugin/server.ts";

function multipartBody(boundary: string, fileBytes: Buffer): Buffer {
  const chunks: Buffer[] = [];
  const push = (text: string) => chunks.push(Buffer.from(text, "utf8"));
  push(`--${boundary}\r\n`);
  push('Content-Disposition: form-data; name="file"; filename="speech.wav"\r\n');
  push("Content-Type: audio/wav\r\n\r\n");
  chunks.push(fileBytes);
  push("\r\n");
  push(`--${boundary}\r\n`);
  push('Content-Disposition: form-data; name="model"\r\n\r\n');
  push("whisper-1\r\n");
  push(`--${boundary}\r\n`);
  push('Content-Disposition: form-data; name="language"\r\n\r\n');
  push("zh\r\n");
  push(`--${boundary}--\r\n`);
  return Buffer.concat(chunks);
}

test("parseMultipartBody：取 file、model、language，保留文件段的 filename 与 Content-Type", () => {
  const boundary = "----VgBoundary123";
  const audio = Buffer.from([0x52, 0x49, 0x46, 0x46, 0x00, 0x01, 0x02, 0xff, 0x0d, 0x0a, 0x2d, 0x2d]);
  const body = multipartBody(boundary, audio);
  const parts = parseMultipartBody(body, boundary);
  assert.ok(parts);
  assert.equal(parts.length, 3);

  const file = parts.find((part) => part.name === "file");
  assert.ok(file);
  assert.equal(file.filename, "speech.wav");
  assert.equal(file.contentType, "audio/wav");
  assert.deepEqual(Buffer.from(file.data), audio, "音频字节原样取出，含 CRLF 与 -- 序列");
  assert.equal(parts.find((part) => part.name === "model")?.data.toString("utf8"), "whisper-1");
  assert.equal(parts.find((part) => part.name === "language")?.data.toString("utf8"), "zh");
});

test("parseMultipartBody：边界缺失、boundary 不匹配、截断的请求体返回 null", () => {
  const boundary = "BOUND";
  const body = multipartBody(boundary, Buffer.from("abc"));
  assert.equal(parseMultipartBody(body, "OTHER"), null);
  assert.equal(parseMultipartBody(body, ""), null);
  assert.equal(parseMultipartBody(Buffer.from("no boundary here"), boundary), null);
  assert.equal(parseMultipartBody(body.subarray(0, body.length - 30), boundary), null);
});

test("parseMultipartBody：空文件段仍然解析出来（由调用方判 400）", () => {
  const boundary = "B";
  const body = multipartBody(boundary, Buffer.alloc(0));
  const parts = parseMultipartBody(body, boundary);
  assert.ok(parts);
  const file = parts.find((part) => part.name === "file");
  assert.ok(file);
  assert.equal(file.data.length, 0);
});

test("extractBoundary：引号与不带引号的 boundary，缺失返回 null", () => {
  assert.equal(extractBoundary("multipart/form-data; boundary=abc123"), "abc123");
  assert.equal(extractBoundary('multipart/form-data; boundary="abc 123"'), "abc 123");
  assert.equal(extractBoundary("multipart/form-data; charset=utf-8; boundary=xyz"), "xyz");
  assert.equal(extractBoundary("multipart/form-data"), null);
  assert.equal(extractBoundary("application/json"), null);
  assert.equal(extractBoundary(undefined), null);
});

test("authorized：Bearer 必须完全一致，长度不同、缺头、空 token 都失败", () => {
  const token = "local-token-abc123";
  assert.equal(authorized(`Bearer ${token}`, token), true);
  assert.equal(authorized(`Bearer ${token}`, `${token}extra`), false);
  assert.equal(authorized("Bearer wrong", token), false);
  assert.equal(authorized(token, token), false);
  assert.equal(authorized(undefined, token), false);
  assert.equal(authorized(`Bearer ${token}`, ""), false);
  assert.equal(authorized([`Bearer ${token}`], token), false);
});

test("Semaphore：在途上限 2、队列上限 4，队列满时拒绝，释放后把槽位交给等待者", async () => {
  const sem = new Semaphore(2, 4);
  const r1 = await sem.acquire();
  const r2 = await sem.acquire();
  assert.equal(sem.inflight, 2);
  assert.equal(sem.waiting, 0);

  const waiters = [sem.acquire(), sem.acquire(), sem.acquire(), sem.acquire()];
  assert.equal(sem.waiting, 4);

  await assert.rejects(() => sem.acquire(), (error: unknown) => error instanceof BusyError);
  assert.equal(sem.waiting, 4, "被拒绝的请求不进入队列");

  let thirdResolved = false;
  waiters[0].then(() => {
    thirdResolved = true;
  });
  r1();
  await waiters[0];
  assert.equal(thirdResolved, true);
  assert.equal(sem.inflight, 2, "槽位直接交给等待者，在途数量不变");
  assert.equal(sem.waiting, 3);

  r2();
  const r3 = await waiters[1];
  assert.equal(sem.inflight, 2);

  // 释放剩余槽位并关闭：未完成的等待者被拒绝
  assert.equal(sem.waiting, 2);

  // 关闭：仍在排队的两个等待者被拒绝，之后的 acquire 也被拒绝
  sem.close();
  await assert.rejects(() => waiters[2], (error: unknown) => error instanceof ClosedError);
  await assert.rejects(() => waiters[3], (error: unknown) => error instanceof ClosedError);
  await assert.rejects(() => sem.acquire(), (error: unknown) => error instanceof ClosedError);
  r3();
});

test("Semaphore：重复调用释放函数不会把在途计数减到负数", async () => {
  const sem = new Semaphore(1, 1);
  const release = await sem.acquire();
  assert.equal(sem.inflight, 1);
  release();
  release();
  release();
  assert.equal(sem.inflight, 0);
  const next = await sem.acquire();
  assert.equal(sem.inflight, 1);
  next();
});
