---
title: "NLog 和 Serilog 怎麼選？從設定到 Log 要送去哪裡"
date: 2022-10-07T05:39:15+08:00
lastmod: 2026-12-30T23:30:00+08:00
draft: false
summary: "NLog 和 Serilog 該選哪一套？比較兩者的設定方式與常見錯誤，並說明結構化 Log 怎麼寫、如何避免記錄到密碼，以及何時需要 Exceptionless、Elastic APM 或 Grafana。"
tags: ["2022鐵人賽", "Serilog", "NLog", "Exceptionless"]
---

> 這篇原本是 2022 年鐵人賽的文章，2026 年 12 月整合當時的 NLog 與 Serilog 共四篇重新改寫，範例在 .NET 10、Serilog.AspNetCore 11.0 與 NLog.Web.AspNetCore 6.3 上執行過。

2022 年把 NLog 和 Serilog 都寫過一輪後，結論是推薦 Serilog，到現在還是一樣。不過這是個人喜好，沒有對錯：兩套都很成熟，也都能透過 `ILogger` 使用，專案已經在用 NLog 而且沒有問題，就不需要為了換而換。

真正影響查問題效率的，是 Log 怎麼寫，以及最後送去哪裡。

## 差別主要在設定

| |Serilog|NLog|
|-|-|-|
|設定的概念|最低等級 + 輸出目的地(Sink)|目的地(Target) + 比對規則(Rule)|
|設定位置|程式碼或 `appsettings.json`|`nlog.config`、`appsettings.json` 或程式碼|
|過濾某個類別|`Override` 寫類別名稱的開頭|規則寫比對字串，並留意規則的順序|
|輸出 JSON|指定 formatter|設定 JsonLayout|
|適合|想用少量設定就開始|需要用規則細分不同的 Log 寫到不同地方|

NLog 的規則很有彈性，但也比較容易寫錯，我自己就寫錯過。2022 年的文章用這條規則，想讓 `Microsoft.AspNetCore` 只記錄 Warning 以上：

```json
{ "logger": "Microsoft.AspNetCore", "minLevel": "Warn", "writeTo": "logconsole" }
```

這次重新執行才發現它沒有作用，每個請求還是多了好幾行框架的 Info。原因有兩個：

1. 沒有加萬用字元，只會比對到名稱剛好是 `Microsoft.AspNetCore` 的 logger，`Microsoft.AspNetCore.Hosting.Diagnostics` 不算。
2. 就算比對到了，後面還有一條 `*` 的規則，同一筆 Log 仍然會被寫進檔案。

正確的寫法是加上 `.*`，並使用 `finalMinLevel`，讓低於 Warning 的 Log 不再往下比對：

```json
"rules": [
  { "logger": "Microsoft.AspNetCore.*", "finalMinLevel": "Warn" },
  { "logger": "*", "minLevel": "Info", "writeTo": "logfile" }
]
```

同樣的需求，Serilog 只要在 `Override` 寫 `"Microsoft.AspNetCore": "Warning"`。這就是我覺得它比較單純的地方。

## Serilog 的基本設定

安裝 `Serilog.AspNetCore`，`Program.cs` 如下：

```csharp
using Serilog;

Log.Logger = new LoggerConfiguration()
    .WriteTo.Console()
    .CreateBootstrapLogger();

try
{
    var builder = WebApplication.CreateBuilder(args);

    builder.Services.AddSerilog((services, configuration) => configuration
        .ReadFrom.Configuration(builder.Configuration)
        .ReadFrom.Services(services)
        .Enrich.FromLogContext());

    var app = builder.Build();
    app.UseSerilogRequestLogging();

    app.Run();
}
catch (Exception exception)
{
    Log.Fatal(exception, "網站啟動失敗");
}
finally
{
    Log.CloseAndFlush();
}
```

- **兩階段初始化**：讀到 `appsettings.json` 之前，還沒有正式的 logger。先用 `CreateBootstrapLogger` 建立一個只寫到 Console 的，啟動階段出錯才看得到原因。設定讀取完成後，會由 `AddSerilog` 的設定完全取代。
- **UseSerilogRequestLogging**：每個請求整理成一行，包含路徑、狀態碼與花費時間。要搭配把 `Microsoft.AspNetCore` 調成 Warning，否則框架原本的請求 Log 還是會出現。
- **CloseAndFlush**：程式結束前把還沒送出的 Log 寫完，少了它，最後幾筆可能會遺失，而那幾筆往往就是當機的原因。

`appsettings.json`：

```json
{
  "Serilog": {
    "MinimumLevel": {
      "Default": "Information",
      "Override": {
        "Microsoft.AspNetCore": "Warning"
      }
    },
    "WriteTo": [
      { "Name": "Console" },
      {
        "Name": "File",
        "Args": {
          "path": "logs/log-.json",
          "rollingInterval": "Day",
          "retainedFileCountLimit": 14,
          "fileSizeLimitBytes": 104857600,
          "rollOnFileSizeLimit": true,
          "formatter": "Serilog.Formatting.Compact.CompactJsonFormatter, Serilog.Formatting.Compact"
        }
      }
    ]
  }
}
```

檔案的部分有兩個預設值要知道：單一檔案上限是 1GB，**寫滿之後會停止寫入，直到下一次換檔**；檔案則保留最近 31 個。流量大的系統要打開 `rollOnFileSizeLimit`，並注意保留數量是算檔案數，不是天數，一天切成好幾個檔案時，能往回查的天數就會變少。

## Log 怎麼寫比用哪一套重要

這部分不管用哪一套都一樣。

### 不要用字串插值

```csharp
logger.LogInformation("建立訂單 {OrderId}", id);  // 建議
logger.LogInformation($"建立訂單 {id}");          // 不建議
```

在 Console 上兩行看起來完全相同，寫成 JSON 就不一樣了：

```json
{"@mt":"建立訂單 {OrderId}","OrderId":7}
{"@mt":"建立訂單 7"}
```

(只保留相關欄位)

第一種有獨立的 `OrderId` 欄位，可以直接查詢訂單 7 的所有紀錄，也能統計「建立訂單」發生幾次。第二種只剩一串文字，每筆訂單的訊息都不同，只能用關鍵字慢慢找。

### 記錄物件時小心敏感資料

`{Order}` 會呼叫 `ToString()`，`{@Order}` 則會把物件拆成欄位。後者很方便，但也會把所有屬性都寫進去：

```csharp
logger.LogInformation("user {@User}", new LoginRequest("bill", "secret123"));
// user {"Account": "bill", "Password": "secret123", "$type": "LoginRequest"}
```

密碼就這樣進了 Log。可以在 `AddSerilog` 裡指定這個類別只輸出哪些欄位：

```csharp
.Destructure.ByTransforming<LoginRequest>(request => new { request.Account })
// user {"Account": "bill"}
```

這只對 `{@User}` 有效。最保險的做法還是只記錄需要的欄位，不要整個物件丟進去。

### 等級對照

三邊的名稱不太一樣，設定時容易寫錯：

|ILogger|Serilog|NLog|
|-|-|-|
|Trace|Verbose|Trace|
|Debug|Debug|Debug|
|Information|Information|Info|
|Warning|Warning|Warn|
|Error|Error|Error|
|Critical|Fatal|Fatal|

## Log 要送去哪裡

只有一台主機時，寫檔案就夠用了。主機變多，或是需要有人主動通知你出錯時，才需要集中的地方。

目前公司是 Serilog 搭配 Exceptionless。它是**可有可無**的：沒有它，Log 一樣完整，有的話看例外比較方便。選哪一個，主要看團隊已經有什麼：

| 選擇 | 擅長 | Serilog 怎麼接 |
|---|---|---|
| 檔案 | 不用額外架設服務 | 內建於 `Serilog.AspNetCore` |
| Exceptionless | 集中查看例外，把相同的錯誤歸在一起 | `Serilog.Sinks.Exceptionless` |
| Elastic APM | 看請求的時間花在哪裡，並對應到 Elasticsearch 裡的 Log | `Elastic.Apm.SerilogEnricher` 加上追蹤編號 |
| Grafana 體系 | Loki 存 Log、Tempo 存追蹤，用 Grafana 一起看 | `Serilog.Sinks.Grafana.Loki`，或用 `Serilog.Sinks.OpenTelemetry` 送到 Collector |

已經有 Elasticsearch 就用 Elastic APM，已經用 Grafana 看監控就接 Loki。兩者都沒有，只是想知道哪裡出錯，Exceptionless 會比較單純。還不確定未來會用哪一套，可以優先考慮 OpenTelemetry，之後換後端時程式改動較少。

### 接上 Exceptionless

安裝 `Serilog.Sinks.Exceptionless`，在 `WriteTo` 多加一段，程式碼完全不用改：

```json
{
  "Name": "Exceptionless",
  "Args": {
    "apiKey": "你的 API Key",
    "serverUrl": "https://你的主機",
    "restrictedToMinimumLevel": "Error"
  }
}
```

`restrictedToMinimumLevel` 讓它只收 Error 以上，一般的 Log 留在檔案就好，錯誤才不會被淹沒。`apiKey` 不要提交到 Git，可以改用環境變數或 User Secrets 提供。

這也是 Serilog 好用的地方：要加、要換、要拿掉，都只是改設定，寫 Log 的程式不需要知道最後送去哪裡。

## 總結

1. NLog 和 Serilog 都可以，我偏好 Serilog，因為設定比較單純。
2. 用 `{OrderId}` 這種寫法，不要用字串插值，之後才查得到。
3. 先從檔案開始，並確認檔案大小與保留數量。
4. Exceptionless、Elastic APM、Grafana 是依照需求與團隊現有的工具再加上去，不是一開始就必備。

## 參考

- [Serilog.AspNetCore](https://github.com/serilog/serilog/tree/main/src/Serilog.AspNetCore)
- [Serilog 檔案輸出的大小與保留設定](https://github.com/serilog/serilog-sinks-file)
- [NLog 設定檔說明](https://github.com/NLog/NLog/wiki/Configuration-file)
- [Exceptionless](https://github.com/exceptionless/Exceptionless)
- [Elastic APM 與 Serilog](https://www.elastic.co/docs/reference/apm/agents/dotnet/serilog)
- [Serilog.Sinks.Grafana.Loki](https://github.com/serilog-contrib/serilog-sinks-grafana-loki)
- [Serilog.Sinks.OpenTelemetry](https://github.com/serilog/serilog-sinks-opentelemetry)
- 2022 年原始範例檔：[Serilog](https://github.com/CI-YU/2022-ITHelp/tree/main/SerilogExample_Advanced)、[NLog](https://github.com/CI-YU/2022-ITHelp/tree/main/NLogExample_Advanced)
