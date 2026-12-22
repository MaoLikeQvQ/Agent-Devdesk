# 算力传输依赖

| 组件 | 上游源码 | 版本 | 许可 | 用途 |
| --- | --- | --- | --- | --- |
| selfsigned | [jfromaniello/selfsigned](https://github.com/jfromaniello/selfsigned) | 5.5.0 | MIT | 使用系统加密能力生成设备证书 |
| multicast-dns | [mafintosh/multicast-dns](https://github.com/mafintosh/multicast-dns) | 7.2.5 | MIT | IPv4 局域网服务发现 |
| @types/multicast-dns | [DefinitelyTyped](https://github.com/DefinitelyTyped/DefinitelyTyped/tree/master/types/multicast-dns) | 7.2.4 | MIT | 开发期类型声明 |

三者均无本地修改。打包脚本按工作区锁文件安装生产依赖，随应用保留其上游许可证。
