# Yosh Commerce Dev 的 Crossmint 询价

Commerce Dev 是独立的 Codex MCP 和本机所有者工具。标准 Pay 和 Stable 不包含它。运行时、配对和订单状态都留在本机的 `~/Library/Application Support/Yosh Commerce Dev`，与正式 Yosh 的钱包和账本隔离。

## 构建和配对

在 macOS arm64 上安装仓库锁定的 Node 依赖，并提供构建脚本要求的官方 Node 压缩包。脚本会校验压缩包的 SHA-256。

```bash
bash scripts/build-yosh-commerce-dev.sh
runtime="$PWD/build.noindex/commerce-dev-delivery"
"$runtime/node" "$runtime/product-checkout-owner.cjs" pair
codex mcp add yosh_commerce_dev -- "$runtime/node" "$runtime/product-checkout-mcp.cjs"
```

在已有 Codex 会话里重新加载 MCP。若需要更换本机连接凭据，在受信任的终端运行所有者工具的 `rotate`，然后重启 Commerce Dev MCP。新连接仍可按原 requestId 查询这个配对成员的订单。

## 发起一笔询价

使用 `request_product_purchase`，提供商品链接、商品名、数量、数字交付方式和含税费总价上限。第一次调用只存草稿。收到 `awaiting_checkout_setup` 后，在本机终端运行：

```bash
python3 "$runtime/enable-product-checkout.py" <checkoutId>
```

首次设置需要正式 Crossmint Project ID 和服务端密钥。给密钥配置 `agent-checkouts.create`、`agent-checkouts.read`、`agent-checkouts.cancel`，无需消息更新权限。终端隐藏密钥输入。每次只允许为一个已核实的数字商品询价，核对确切的商品链接、金额上限、访客必须先付卡款才能下单的条件，以及本次供应商服务费。如果不能确认商品需要非零卡款，退出确认。[Crossmint 无购买测试](https://docs.crossmint.com/agents/checkouts/test-agent-checkouts#stop-at-the-payment-step)

在 Codex 中用同一个 requestId 继续。每份许可使用独立访客身份，不附带买家档案、已登录的商家会话或付款凭据，也不接受替代商品。Crossmint 的创建接口没有通用的 dry-run 开关，询价仅适用于已核实的商品。MCP 不回答付款请求或任何后续结账输入。[创建结账 API](https://docs.crossmint.com/api-reference/agent-checkouts/create-agent-checkout)

## 查询、暂停与恢复

用 `get_product_purchase` 读取原单。在 `price_review_ready` 查看确切总价；如要结束本次询价，用所有者工具 `cancel <checkoutId>`，再查询确认取消。 `includePaymentHistory: true` 可核对原付款请求及对应提交记录。付款、商家接单和交付需要各自的证据。

- `pause` 阻止新启动，`resume` 恢复新启动，已启动的原单仍可查询。
- `revoke <checkoutId>` 撤回尚未使用的这笔许可。启动后改走原单取消。
- `unknown_lookup_original` 表示 Yosh 已持久化一次尝试。通过所有者工具 `recover <checkoutId> <originalRunId>` 按精确输入和关联标记恢复原单。重试原 requestId 不会创建第二笔。

已有 Commerce Dev 原单保留原供应商身份和请求格式，可查询、恢复或取消。旧版通过 RC5 后端创建的独立库保留在原位置；本运行时只读写 Commerce Dev 的订单库。

## 官方测试卡

传入 `environment: "staging"` 使用固定数字商品测试草稿和官方测试卡。在已配置的 Crossmint Cards Quickstart 中用 `scripts/install-crossmint-staging-page.sh <项目目录>` 安装确认页。开发服务运行后，所有者工具的 `open-staging <checkoutId>` 打开原测试单确认。用已登录的测试账户完成验证，随后用 `get_product_purchase` 查回授权。
