---
title: "Newtonsoft.Json 換成 System.Text.Json：中文變成 Unicode，LINE 串接也跟著異常"
date: 2022-09-28T00:02:35+08:00
lastmod: 2026-12-31T12:00:00+08:00
draft: false
summary: "從 Newtonsoft.Json 換成 System.Text.Json 後，中文變成 Unicode，LINE 串接也跟著異常。說明簽章驗證失敗的原因、正確的做法，以及其他轉換時容易少資料的差異。"
tags: ["2022鐵人賽", "System.Text.Json", "Newtonsoft.Json", "LINE"]
---

> 這篇原本是 2022 年鐵人賽的文章，2026 年 12 月整合當時的 System.Text.Json 共三篇重新改寫，範例在 .NET 10 與 Newtonsoft.Json 13.0.4 上執行過。

把專案從 Newtonsoft.Json 換成 System.Text.Json 後，中文全部變成 `\u4E2D\u6587` 這種 Unicode 編碼，原本正常的 LINE API 串接也跟著異常。

```csharp
var user = new User("中文名", 18);

JsonConvert.SerializeObject(user);   // {"Name":"中文名","Age":18}
JsonSerializer.Serialize(user);      // {"Name":"\u4E2D\u6587\u540D","Age":18}
```

最直覺的解法是改設定，讓中文不要被轉換。但這不一定能解決問題，要先知道為什麼會異常。

## 變成 Unicode 不等於壞掉

System.Text.Json 預設會把所有非 ASCII 字元，以及 `<`、`>`、`&` 這類 HTML 特殊字元轉成 `\uXXXX`，目的是降低內容被放進網頁時的 XSS 風險。

在 JSON 的規格裡，`"\u4E2D\u6587"` 和 `"中文"` 是**同一個字串**。對方只要用正常的 JSON 套件解析，拿到的都是「中文」。

所以會出問題的，是把 JSON 當成**純文字**處理的地方：

- 用 JSON 的內容計算或驗證簽章
- 把 JSON 字串又序列化一次
- 直接比對字串，或是直接顯示給人看

LINE 的 webhook 就屬於第一種。

## LINE webhook 的簽章驗證

LINE 送 webhook 過來時，會用 Channel secret 對**原始的請求內容**計算 HMAC-SHA256，放在 `x-line-signature` 標頭。我們要用同樣的方式算一次，結果相同才能確定是 LINE 送的。

容易出錯的寫法，是讓框架先把內容轉成物件，驗證時再轉回字串：

```csharp
// 不要這樣做
var body = JsonSerializer.Serialize(webhook);
var isValid = Verify(body, signature);
```

轉回來的字串只要差一個字元，簽章就完全不同。我用同一段 webhook 內容測試：

| 轉回字串的方式 | 只有中文 | 中文加上 😀 |
|---|---|---|
| Newtonsoft.Json | 通過 | 通過 |
| System.Text.Json 預設 | 失敗 | 失敗 |
| System.Text.Json 設定不轉換中文 | 通過 | **失敗** |

Newtonsoft.Json 會通過只是剛好：它不轉換中文，輸出的格式又和 LINE 送來的一樣。原始內容只要多一個空白，它也會失敗。

最麻煩的是第三列。改完設定後用中文測試一切正常，上線後有人傳了表情符號才會失敗，因為 emoji 不管怎麼設定都還是會被轉換。

### 正確的做法

LINE 的文件寫得很清楚，驗證簽章之前不要對內容做任何修改，包含反序列化。先讀取原始內容，驗證通過再解析：

```csharp
app.MapPost("/webhook", async (HttpRequest request) =>
{
    using var stream = new MemoryStream();
    await request.Body.CopyToAsync(stream);
    var body = stream.ToArray();

    if (!LineSignature.IsValid(body, request.Headers["x-line-signature"], channelSecret))
    {
        return Results.Unauthorized();
    }

    var webhook = JsonSerializer.Deserialize<LineWebhook>(body, JsonSerializerOptions.Web);
    // 處理事件
    return Results.Ok();
});
```

```csharp
public static class LineSignature
{
    public static bool IsValid(byte[] body, string? signature, string channelSecret)
    {
        if (string.IsNullOrEmpty(signature))
        {
            return false;
        }

        var hash = HMACSHA256.HashData(Encoding.UTF8.GetBytes(channelSecret), body);
        var expected = Convert.ToBase64String(hash);

        return CryptographicOperations.FixedTimeEquals(
            Encoding.UTF8.GetBytes(expected), Encoding.UTF8.GetBytes(signature));
    }
}
```

這樣不管用哪一套 JSON 套件，結果都一樣。其他會驗證簽章的服務，例如金流，也是相同的道理：**簽章用的字串和實際收送的字串，必須是同一份**。

## 傳送訊息時變成亂碼

另一個方向是我們呼叫 LINE。如果使用者收到的訊息直接出現 `\u4E2D\u6587` 這串文字，通常是序列化了兩次：

```csharp
var json = JsonSerializer.Serialize(user);
await httpClient.PostAsJsonAsync(url, json);   // json 已經是字串，又被序列化一次
```

實際送出的是一個字串，而不是物件：

```json
"{\u0022Name\u0022:\u0022\\u4E2D\\u6587\\u540D\u0022,\u0022Age\u0022:18}"
```

`\u4E2D` 的反斜線多了一層，對方解析一次之後，拿到的還是編碼。整包都這樣送，對方多半會直接回傳格式錯誤；如果只有其中一個欄位先被序列化過，就會變成使用者看到亂碼。

兩種寫法選一種就好：

```csharp
// 直接傳物件
await httpClient.PostAsJsonAsync(url, user);

// 或是自己序列化，再包成 StringContent
await httpClient.PostAsync(url, new StringContent(json, Encoding.UTF8, "application/json"));
```

## 真的不想轉換中文時

寫 Log、輸出檔案或顯示給人看，中文還是直接看得懂比較好，可以指定 `Encoder`：

```csharp
var options = new JsonSerializerOptions
{
    Encoder = JavaScriptEncoder.Create(UnicodeRanges.All)
};
```

另一個選擇是 `JavaScriptEncoder.UnsafeRelaxedJsonEscaping`，差別如下：

| 內容 | 預設 | `UnicodeRanges.All` | `UnsafeRelaxedJsonEscaping` | Newtonsoft.Json |
|---|---|---|---|---|
| 中文 | 轉換 | 不轉換 | 不轉換 | 不轉換 |
| `<` `>` `&` `'` `+` | 轉換 | 轉換 | 不轉換 | 不轉換 |
| 全形空格 | 轉換 | 轉換 | 轉換 | 不轉換 |
| emoji | 轉換 | 轉換 | 轉換 | 不轉換 |

我會優先用 `UnicodeRanges.All`。`UnsafeRelaxedJsonEscaping` 名稱裡的 Unsafe 是指不處理 HTML 特殊字元，輸出**不能直接放進 HTML 或 `<script>`**。

ASP.NET Core 的 API 回應不用另外設定，直接回傳物件，中文本來就不會被轉換。如果 API 回傳的中文是 Unicode，通常是自己先呼叫了 `JsonSerializer.Serialize` 再回傳字串，改成直接回傳物件就好。

## 其他轉換時會遇到的差異

中文只是最明顯的一個。System.Text.Json 預設比較嚴格，同樣的資料，Newtonsoft.Json 讀得到，它可能拋出例外，或是更糟，什麼都不說：

| 情況 | Newtonsoft.Json | System.Text.Json 預設 | 處理方式 |
|---|---|---|---|
| JSON 是 `name`，屬性是 `Name` | 讀得到 | **沒有例外，值是 null** | 使用 `JsonSerializerOptions.Web` |
| 屬性加了 `[JsonProperty("user_name")]` | 使用 `user_name` | **沒有例外，直接忽略** | 改成 `[JsonPropertyName("user_name")]` |
| 公開欄位(沒有 `get; set;`) | 會輸出 | **沒有例外，直接略過** | 改成屬性，或設定 `IncludeFields` |
| 數字寫成 `"18"` | 讀得到 | 拋出例外 | 使用 `JsonSerializerOptions.Web` |
| 字串欄位收到數字 `123` | 轉成 `"123"` | 拋出例外 | 自訂 converter |
| 列舉寫成 `"Monday"` | 讀得到 | 拋出例外 | 加上 `JsonStringEnumConverter` |
| 日期 `2026/12/31 10:00:00` | 讀得到 | 拋出例外 | 改用 ISO 8601，或自訂 converter |

要特別小心前三個，程式不會報錯，只會少了資料。轉換時可以先搜尋專案裡的 `[JsonProperty`，漏改的話編譯一樣會過。

`JsonSerializerOptions.Web` 從 .NET 9 開始提供，和 ASP.NET Core 使用相同的規則：輸出小駝峰、讀取時不分大小寫，也接受用引號包起來的數字。所以常會出現「Controller 收得到資料，自己呼叫 `Deserialize` 卻是 null」的情況，兩邊的預設值本來就不同。

### API 回傳要用大駝峰

ASP.NET Core 預設會把 `TemperatureCelsius` 輸出成 `temperatureCelsius`。如果前端或舊系統需要維持大駝峰，在 `Program.cs` 設定：

```csharp
builder.Services.AddControllers().AddJsonOptions(options =>
{
    options.JsonSerializerOptions.PropertyNamingPolicy = null;
});
```

這會影響所有 Controller 的回應，已經有人在使用的 API 不要隨意更改。

## 要不要換

新專案直接用內建的 System.Text.Json，不用多裝套件。

舊專案沒有遇到問題，就不需要特地換。Newtonsoft.Json 還是可以繼續用，換了反而要把上面那張表全部檢查一次。真的要換，建議先替現有的 JSON 寫測試，用實際收過的資料比對前後結果，尤其是和外部系統串接的部分。

## 總結

1. 中文變成 `\uXXXX` 仍然是正確的 JSON，正常解析後內容相同。
2. LINE webhook 要用原始的請求內容驗證簽章，不要轉成物件再轉回來。
3. 訊息出現 `\u4E2D` 的文字，先檢查是不是序列化了兩次。
4. 換套件時，最要小心的是不會報錯、只會少資料的差異。

## 參考

- [從 Newtonsoft.Json 移轉至 System.Text.Json](https://learn.microsoft.com/zh-tw/dotnet/standard/serialization/system-text-json/migrate-from-newtonsoft)
- [自訂 System.Text.Json 的字元編碼](https://learn.microsoft.com/zh-tw/dotnet/standard/serialization/system-text-json/character-encoding)
- [LINE：驗證 webhook 簽章](https://developers.line.biz/en/docs/messaging-api/verify-webhook-signature/)
- 2022 年原始範例檔：[序列化](https://github.com/CI-YU/2022-ITHelp/tree/main/JsonExample)、[Unicode](https://github.com/CI-YU/2022-ITHelp/tree/main/JsonExample_Advanced)、[大駝峰](https://github.com/CI-YU/2022-ITHelp/tree/main/JsonExample_Advanced_Deserialize)
