# 签名与信任库运维 Runbook

适用范围：安装证明（attestation）、交付证明（delivery）、A-SBOM、技能签名与 `.agents/config/trust-store.json`。本流程只操作本地文件和仓库内信任配置，不连接远端平台。

## 1. 安全边界

- 签名证明完整性、来源与签名时间，不提供加密或保密；私钥不得进入 git、日志、聊天或工件包。
- 默认私钥位于 `.agents/keys/`，安装器已将该目录加入 `.gitignore`。`govern fix` 可能生成 legacy `.agents/notary/private.pem`；使用前必须移到受控密钥库，并确认私钥路径已被忽略。
- 公钥、签名和信任库可以入库，但信任库变更必须经过独立复核；不得仅凭聊天消息添加签名者。
- `verify-sig --key <公钥>` 只验证密码学签名，不查询信任库；技能与供应链探针才使用 `trust-store.json` 判定签名者是否受信任。
- 本流程不生成、不展示、不提交真实私钥。示例中的路径与指纹均为占位符。

## 2. 责任与记录

| 角色 | 职责 |
| --- | --- |
| 密钥保管人 | 保管私钥与访问权限，执行生成、轮换和销毁 |
| 发布签名人 | 在受控环境对已验收工件签名 |
| 独立验证人 | 用分发的公钥验签，并核对信任库变更 |
| 事件负责人 | 泄露或撤销时停用签名、保留证据、协调重签与通知 |

密钥台账至少记录：密钥标识、算法、公钥指纹、公钥路径、保管位置、责任人、启用时间、复评/轮换日期、状态与签名范围。台账不得记录私钥内容。

## 3. 首次启用

1. 在受控签名环境生成专用密钥，不复用个人开发密钥：

   ```bash
   flow-kit keygen --name release --type ed25519 --out .agents/keys --json
   ```

2. 记录输出中的公钥指纹，通过独立渠道分发公钥；私钥仅由保管人持有。
3. 验证私钥未被 git 跟踪，公钥与签名可以提交：

   ```bash
   git check-ignore -v .agents/keys/release.pem
   ```

4. 登记受信任签名者：

   ```bash
   flow-kit govern trust add --fingerprint '<公钥指纹>' --name '<团队或发布身份>'
   flow-kit govern trust list --json
   ```

5. 对安装证明签名并立即验签：

   ```bash
   flow-kit doctor --attest --sign --key .agents/keys/release.pem --out evidence/attestation.json
   flow-kit verify-sig attestation --file evidence/attestation.json --sig evidence/attestation.json.sig --key .agents/keys/release.pub.pem
   ```

6. 对 A-SBOM 签名并验签：

   ```bash
   flow-kit sbom export evidence/sbom.json --sign --key .agents/keys/release.pem
   flow-kit sbom verify evidence/sbom.json --key .agents/keys/release.pub.pem
   ```

7. 对交付证明（delivery attestation）签名并验签（签名目标支持 `delivery`，默认签名路径为 `<file>.sig`）：

   ```bash
   flow-kit sign delivery --file evidence/delivery-attestation.json --key .agents/keys/release.pem
   flow-kit verify-sig delivery --file evidence/delivery-attestation.json --sig evidence/delivery-attestation.json.sig --key .agents/keys/release.pub.pem
   ```

验收：验签退出码为 0；签名文件中的 `publicKeyFingerprint` 与台账一致；`git status` 不含私钥。

## 4. 日常签名与核验

- 每次发布使用新的证明与 SBOM 工件，签名后不再修改载荷；载荷变化必须重新签名。
- 验证人必须使用独立分发的公钥，不接受签名人同批提供的替换公钥。
- CI 至少执行 `verify-sig` 或 `sbom verify`，并运行 `flow-kit govern status` 检查供应链探针。
- 启用技能签名时，在独立复核后将 `.agents/config/trust-store.json` 的 `enforceSignedSkills` 设为 `true`，再运行 `flow-kit govern status`；不得只开启开关而不验证现有技能均可信。

## 5. 轮换

1. 生成新密钥并记录新指纹；不要用 `--force` 覆盖旧密钥。
2. 先将新公钥加入信任库，完成新密钥签名/验签冒烟。
3. 分发新公钥并切换签名流程；在重叠期内保留旧公钥，仅用于验证历史工件。
4. 使用新密钥重签仍需有效的证明、SBOM 和技能。
5. 确认所有消费方已切换后，从信任库移除旧指纹，并将旧私钥按保留策略销毁。

轮换验收：新工件全部用新指纹签名且验签通过；旧指纹仅保留在历史验证清单中；无私钥进入仓库。

## 6. 撤销

1. 立即从信任库移除指纹：

   ```bash
   flow-kit govern trust remove --fingerprint '<待撤销指纹>'
   ```

2. 停止使用对应私钥，冻结其签名流水线；清除缓存副本和待发布工件。
3. 用仍受信任的密钥重签有效工件，并通知验证人更新公钥集。
4. 保留撤销时间、原因、影响工件清单与替代指纹。不要删除 git 历史来掩盖已签发工件。

## 7. 私钥泄露应急

1. 按第 6 节撤销信任，必要时同时停用全部签名作业。
2. 在隔离环境生成替代密钥；不得继续使用或“测试”已泄露私钥。
3. 审计泄露后的签名、发布记录和访问日志，识别被签工件与潜在篡改。
4. 从可信基线重签受影响工件；无法确认完整性的工件作废并重新生成。
5. 通知仓库管理员、发布负责人和下游消费方，记录事件与整改证据。
6. 完成后运行 `flow-kit govern status`、`flow-kit doctor` 和对应验签命令，确认旧指纹不再受信任且新链可用。

## 8. 验证清单

- [ ] 公钥指纹与台账、签名文件、信任库一致。
- [ ] 正常工件验签通过；修改载荷后验签失败。
- [ ] 未受信任指纹无法通过技能/供应链探针。
- [ ] 私钥未被 git 跟踪，legacy 私钥路径已隔离或忽略。
- [ ] 轮换与撤销均有独立复核和影响工件记录。
