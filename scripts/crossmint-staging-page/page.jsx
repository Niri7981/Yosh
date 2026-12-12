"use client";

import { useEffect, useRef, useState } from "react";
import { useParams } from "next/navigation";
import { useStytch, useStytchUser } from "@stytch/nextjs";
import { OrderIntentVerification } from "@crossmint/client-sdk-react-ui";
import styles from "./order.module.css";
import { verificationAppearance } from "@/lib/verification-appearance";

const statuses = {
  awaiting_owner_confirmation:"等待你确认", checking_original_authorization:"正在查回原授权",
  network_not_ready:"测试卡网络尚未完成验证", verified:"Crossmint 已确认这笔测试授权",
  expired:"这笔测试授权已过期", cancelled:"这笔测试授权已取消", balance_changed:"测试卡可用额度已变化",
};
const errors = {
  PRODUCT_STAGING_OWNER_REQUIRED:"本次确认链接已失效，请从 Yosh 重新打开原单。",
  PRODUCT_STAGING_SIGN_IN_REQUIRED:"请重新登录测试账户，再回到这里刷新。",
  PRODUCT_STAGING_TEST_CARD_REQUIRED:"当前账户没有匹配的 Visa 4242 测试卡。",
  PRODUCT_STAGING_TERMS_MISMATCH:"原订单与测试授权内容不一致，Yosh 已停止本次核对。",
  CROSSMINT_STAGING_ALLOWANCE_NOT_FOUND:"Crossmint 尚未列出原授权，可稍后查回。",
  PRODUCT_CHECKOUT_PAUSED:"Yosh 已暂停。",
};

async function load(checkoutId,ticket,action,token,signal,extra = {}) {
    const response = await fetch("/api/yosh-staging-order",{method:"POST",cache:"no-store",signal,
      headers:{"content-type":"application/json"},body:JSON.stringify({action,checkoutId,ticket,jwt:token,...extra})});
    const data = await response.json();
    if (!response.ok) throw Error(errors[data.error] ?? "暂时无法核对，请刷新原订单状态。");
    return data;
  }

export default function StagingOrder() {
  const {checkoutId} = useParams();
  const stytch = useStytch();
  const {user,isInitialized} = useStytchUser();
  const ticket = useRef("");
  const [result,setResult] = useState(null);
  const [card,setCard] = useState("");
  const [error,setError] = useState("");
  const [busy,setBusy] = useState(false);
  const [verify,setVerify] = useState(false);
  const [retry,setRetry] = useState(0);

  useEffect(() => {
    const storage = "yosh-staging-review-" + checkoutId;
    const fragment = location.hash.slice(1);
    if (/^[\w-]{43}$/.test(fragment)) {
      sessionStorage.setItem(storage,fragment);
      history.replaceState(null,"",location.pathname);
    }
    ticket.current = sessionStorage.getItem(storage) || "";
    const controller = new AbortController();
    async function read() {
      if (!ticket.current) throw Error(errors.PRODUCT_STAGING_OWNER_REQUIRED);
      if (!user) return;
      const token = stytch.session.getTokens()?.session_jwt;
      if (!token) throw Error(errors.PRODUCT_STAGING_SIGN_IN_REQUIRED);
      const data = await load(checkoutId,ticket.current,"view",token,controller.signal);
      if (controller.signal.aborted) return;
      setError("");
      setResult(data);
      setCard(data.cards?.length === 1 ? data.cards[0].id : "");
    }
    read().catch(e => {if (!controller.signal.aborted) setError(e.message);})
      .finally(() => {if (!controller.signal.aborted) setBusy(false);});
    return () => controller.abort();
  },[user,stytch,checkoutId,retry]);
  async function submit(action) {
    setBusy(true);
    setVerify(false);
    setError("");
    try {
      const token = stytch.session.getTokens()?.session_jwt;
      if (!token) throw Error(errors.PRODUCT_STAGING_SIGN_IN_REQUIRED);
      const data = await load(checkoutId,ticket.current,action,token,undefined,action === "approve" ? {binding:result.order.binding,paymentMethodId:card} : {});
      setResult(data);
      if (action === "approve" && data.verify) setVerify(true);
    } catch (e) { setError(e.message); }
    finally { setBusy(false); }
  }
  const order = result?.order;
  const confirmed = order?.status === "verified";
  const awaiting = order?.status === "awaiting_owner_confirmation";
  return <main lang="zh-CN" className={styles.canvas}><article className={styles.sheet}>
    <header className={styles.mast}><b>Yosh</b><span>Crossmint Staging</span></header>
    <h1 aria-live="polite">{confirmed && <span className={styles.check} aria-hidden="true">✓</span>}{confirmed ? "测试授权已确认" : "测试订单确认"}</h1>
    <p className={styles.note}>{confirmed ? "本次实际扣款为零，可以关闭此页。" : "使用测试卡，实际扣款为零。"}</p>
    {isInitialized && !user && <p><a className="underline" href="/login" target="_blank" rel="noreferrer">登录原测试账户</a>，然后回到此页刷新。</p>}
    {order && <>
      <section className={styles.amount} aria-label="测试订单总额">
        <span>授权金额</span>
        <strong>{(BigInt(order.totalMinor)/100n).toString()}.{order.totalMinor.slice(-2).padStart(2,"0")} <small>USD</small></strong>
        <span>含税费 · 固定测试数据</span>
      </section>
      <h2>{order.productLabel}</h2>
      <p className={styles.note}>{order.merchant.name} · 数字下载 × {order.quantity}</p>
      <details><summary>订单详情</summary><p>{order.merchant.url}</p><p>Yosh 订单 {order.checkoutId}</p></details>
      {!confirmed && !awaiting && <p role="status" className={styles.status}>{statuses[order.status] ?? order.status}</p>}
      {awaiting && result.cards?.length > 0 && <label>测试卡 <select className="border p-1" value={card} onChange={e => setCard(e.target.value)}>
        <option value="">选择测试卡</option>{result.cards.map(c => <option key={c.id} value={c.id}>{c.label}</option>)}
      </select></label>}
      {awaiting && result.cards?.length === 0 && <p>{errors.PRODUCT_STAGING_TEST_CARD_REQUIRED}</p>}
      {awaiting && <div><button className={styles.primary} disabled={!card || busy} onClick={() => submit("approve")}>确认测试卡授权</button></div>}
      {result.verify && !verify && <button className={styles.primary} disabled={busy} onClick={() => setVerify(true)}>验证测试卡</button>}
      {verify && result.verify && <OrderIntentVerification orderIntent={result.verify} displayName="Yosh" appearance={verificationAppearance}
        onVerificationComplete={() => submit("refresh")} onVerificationError={() => {setVerify(false);setError("测试卡验证尚未完成，可以重新验证。");}}/>}
    </>}
    {busy && <p role="status">正在向 Crossmint 核对…</p>}
    {error && <p role="alert">{error}</p>}
    {user && !verify && <button className={styles.secondary} disabled={busy} onClick={() => {setBusy(true);setRetry(n => n+1);}}>刷新原单状态</button>}
  </article></main>;
}
