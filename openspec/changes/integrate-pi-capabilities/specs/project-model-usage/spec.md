# Spec Delta

## ADDED Requirements

### Requirement: 预热和外部费用可辨识

应用 SHALL 默认关闭缓存预热，选择预热时告知额外请求。外部调用展示来源、状态、耗时及已知费用，缺价时明确标记。

#### Scenario: 计价未知
- **WHEN** 供应商没有提供费用
- **THEN** 该次调用可追溯，未知费用不计作免费或估造 Token

#### Scenario: 保持默认设置
- **WHEN** 用户未启用预热
- **THEN** SDK 不会自主发出用于维持缓存的额外请求
