# 算力传输依赖

| 组件 | 上游源码 | 版本 | 许可 | 用途 |
| --- | --- | --- | --- | --- |
| selfsigned | [jfromaniello/selfsigned](https://github.com/jfromaniello/selfsigned) | 5.5.0 | MIT | 使用系统加密能力生成设备证书 |
| multicast-dns | [mafintosh/multicast-dns](https://github.com/mafintosh/multicast-dns) | 7.2.5 | MIT | IPv4 局域网服务发现 |
| @types/multicast-dns | [DefinitelyTyped](https://github.com/DefinitelyTyped/DefinitelyTyped/tree/master/types/multicast-dns) | 7.2.4 | MIT | 开发期类型声明 |

三者均无本地修改。发行侧车由 pnpm deploy 携带生产依赖及其上游许可证。
