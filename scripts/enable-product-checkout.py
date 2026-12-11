"""Review one persisted Yosh checkout locally. Secrets never go on an argument or into chat."""
import datetime
import getpass
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import uuid


def main():
    bundle = Path(__file__).resolve().parent
    node, cli = bundle / "node", bundle / "product-checkout-owner.cjs"
    if len(sys.argv) != 2 or not sys.stdin.isatty():
        raise ValueError("请在自己 Mac 的终端运行此文件，并在后面加上 Yosh 的 checkoutId。")

    def owner(*args, data=None):
        with tempfile.TemporaryDirectory(prefix="yosh-crossmint-") as directory:
            path = Path(directory) / "input.json"
            with path.open("x+b") as secret:
                if data is not None:
                    secret.write(json.dumps(data).encode())
                    secret.seek(0)
                proc = subprocess.run([node, cli, *args], stdin=secret, capture_output=True, check=False)
        if proc.returncode:
            raise ValueError("Yosh 未接受这项设置：" + proc.stderr.decode().strip().splitlines()[-1])
        return json.loads(proc.stdout)

    draft = owner("show", sys.argv[1])
    terms = draft["terms"]
    if terms.get("environment") == "staging" or terms["fulfillment"] != "digital":
        raise ValueError("这里只允许为数字商品发起访客询价。")
    print(terms["productLabel"], terms["productUrl"])
    cents = int(terms["maximumMinor"])
    print(f"数量 {terms['quantity']}，到手总价上限 USD {cents // 100}.{cents % 100:02d}。仅询价，不提交商品付款。")
    identity = owner("account")
    if identity["status"] != "connected":
        print("请用只含 agent-checkouts.create、agent-checkouts.read、agent-checkouts.cancel 的正式项目 Server key。")
        identity = {"providerProjectId": input("Crossmint production project ID: ").strip(),
                    "providerUserId": "yosh-price-" + str(uuid.uuid4())}
        owner("connect", data={**identity, "serverKey": getpass.getpass("Crossmint production server key（隐藏输入）: ")})
    print("请核对这个确切商品的访客结账确实需支付非零金额，并且没有银行卡授权就无法下单。")
    print("如果商家允许零元下单、延后收款，或无法核实这些条件，请退出。")
    evidence = input("核实后请填写依据，直接回车则退出：").strip()
    if not evidence:
        return
    print("Crossmint 启动一次结账可能收取 $0.05 服务费。")
    choice = input("已核实项目有免费次数请输入 free，接受本次最多 $0.05 服务费请输入 0.05，其他输入退出：").strip()
    fees = {"free": "verified_unused_free_quota", "0.05": "accept_one_run_up_to_5_us_cents"}
    if choice not in fees:
        return
    now = datetime.datetime.now(datetime.timezone.utc)
    expires = (now + datetime.timedelta(minutes=15)).isoformat()
    owner("enable", data={"checkoutId": draft["checkoutId"], "binding": draft["binding"],
          "fee": fees[choice], "feeCheckedAt": now.isoformat(), "expiresAt": expires,
          "target": {"exactProductUrl": terms["productUrl"], "verifiedUntil": expires,
                     "enforcement": "guest_card_authorization_required_before_order", "evidenceRef": evidence}})
    print("已允许 Yosh 为这一笔取结账总价。返回 Codex 后用同一个 requestId 继续。")


if __name__ == "__main__":
    os.umask(0o077)
    try:
        main()
    except (ValueError, KeyboardInterrupt, EOFError) as exc:
        sys.exit(str(exc) or "已退出。")
