---
title: "HttpClient 單元測試：程式會呼叫外部 API，該怎麼測？"
date: 2022-10-10T02:39:15+08:00
lastmod: 2026-12-30T12:00:00+08:00
draft: false
summary: "程式會呼叫外部 API 時，單元測試該怎麼寫？用假的 HttpMessageHandler 測試成功、錯誤狀態碼、逾時與重試，並說明為什麼要用 IHttpClientFactory 管理連線。"
tags: ["2022鐵人賽", "單元測試", "HttpClient", "面試"]
---

> 這篇原本是 2022 年鐵人賽的文章，2026 年 12 月重新改寫，範例在 .NET 10、xUnit 2.9 與 Moq 4.21 上執行過。

面試的時候被問到：「程式裡有呼叫**外部 API**，單元測試要怎麼寫？」稍微查一下其實很簡單，怎麼當下答不出來呢？

先講答案：**不要去模擬 `HttpClient`，要換掉它底下的 `HttpMessageHandler`。**

`HttpClient` 本身不負責傳送，`GetAsync`、`PostAsync` 最後都會交給 `HttpMessageHandler.SendAsync`。只要換成自己寫的 handler，程式就會走完組網址、判斷狀態碼、解析 JSON 的流程，但不會真的連到外部。

## 先把 HttpClient 交給 IHttpClientFactory

**不要相信自己可以有效管理連線**。自己管理沒有出事，很可能只是流量不夠高，還沒讓你碰到問題，乖乖使用微軟提供的 `IHttpClientFactory` 就好。

自己管理常見的兩種寫法，各有各的問題：

| 寫法 | 流量低時 | 可能發生的問題 |
|---|---|---|
| 每次請求都 `new HttpClient()` 再 Dispose | 看起來正常 | 連線關閉後，連接埠不會立刻釋放，請求一多就可能耗盡 |
| 整個程式共用一個 `static HttpClient` | 看起來正常 | 連線一直沿用，對方的 DNS 換了 IP 也不會發現 |

`IHttpClientFactory` 會共用並定期更換底層的 handler(預設 2 分鐘)，同時處理這兩個問題。微軟文件也有另一種做法，是長期共用一個 `HttpClient` 並設定 `PooledConnectionLifetime`，但前提是你要記得設定。

在 `Program.cs` 註冊：

```csharp
builder.Services.AddHttpClient<AccountClient>(client =>
    client.BaseAddress = new Uri("https://api.example.com/v1/"));
```

這種寫法稱為具型別用戶端(Typed Client)，工廠會把準備好的 `HttpClient` 傳進建構子。對測試也有好處：類別只依賴 `HttpClient`，測試時不需要再模擬一層 `IHttpClientFactory`。

> 具型別用戶端不要注入到 Singleton 服務，否則 `HttpClient` 會被一直留著，handler 就沒有機會更換。

## 要測試的程式

依照編號取得帳號，找不到時回傳 `null`，其他錯誤則拋出例外：

```csharp
public record Account(string Name, int Age);

public class AccountClient(HttpClient httpClient)
{
    public async Task<Account?> GetAsync(int id, CancellationToken cancellationToken = default)
    {
        using var response = await httpClient.GetAsync($"accounts/{id}", cancellationToken);

        if (response.StatusCode == HttpStatusCode.NotFound)
        {
            return null;
        }

        response.EnsureSuccessStatusCode();
        return await response.Content.ReadFromJsonAsync<Account>(cancellationToken);
    }
}
```

我在 2022 年的版本是失敗時一律回傳空字串，這樣呼叫端分不出來是「沒有資料」還是「對方掛了」，所以這次把兩種情況分開。

## 寫一個假的 HttpMessageHandler

```csharp
public class StubHttpMessageHandler(
    Func<HttpRequestMessage, CancellationToken, Task<HttpResponseMessage>> respond) : HttpMessageHandler
{
    public List<(HttpMethod Method, Uri? Uri)> Requests { get; } = [];

    public StubHttpMessageHandler(Func<HttpRequestMessage, HttpResponseMessage> respond)
        : this((request, _) => Task.FromResult(respond(request))) { }

    protected override Task<HttpResponseMessage> SendAsync(
        HttpRequestMessage request, CancellationToken cancellationToken)
    {
        Requests.Add((request.Method, request.RequestUri));
        return respond(request, cancellationToken);
    }
}
```

它只做兩件事：記錄收到的請求，並回傳測試指定的內容。

測試類別裡再準備兩個小工具：

```csharp
private static HttpResponseMessage Json(string json) =>
    new(HttpStatusCode.OK) { Content = new StringContent(json, Encoding.UTF8, "application/json") };

private static AccountClient CreateClient(HttpMessageHandler handler) =>
    new(new HttpClient(handler) { BaseAddress = new Uri("https://api.example.com/v1/") });
```

測試裡可以直接 `new HttpClient(handler)`，因為假的 handler 不會建立連線，沒有前面說的問題。

## 測試成功的情況

```csharp
[Fact]
public async Task GetAsync_成功時_回傳帳號並呼叫正確的網址()
{
    // Arrange
    var handler = new StubHttpMessageHandler(_ => Json("""{"name":"bill","age":18}"""));

    // Act
    var account = await CreateClient(handler).GetAsync(1);

    // Assert
    Assert.Equal(new Account("bill", 18), account);
    var request = Assert.Single(handler.Requests);
    Assert.Equal(HttpMethod.Get, request.Method);
    Assert.Equal("https://api.example.com/v1/accounts/1", request.Uri?.ToString());
}
```

除了回傳值，**送出去的請求也要檢查**。假的 handler 不管收到什麼網址都會回傳成功，如果只驗證回傳值，網址寫錯測試還是會通過。

## 測試失敗的情況

外部 API 不是我們能控制的，失敗的情況比成功更值得測試。

### 狀態碼

```csharp
[Fact]
public async Task GetAsync_找不到帳號時_回傳Null()
{
    var handler = new StubHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.NotFound));

    Assert.Null(await CreateClient(handler).GetAsync(1));
}

[Theory]
[InlineData(HttpStatusCode.Unauthorized)]
[InlineData(HttpStatusCode.TooManyRequests)]
[InlineData(HttpStatusCode.InternalServerError)]
public async Task GetAsync_其他錯誤狀態碼_拋出例外(HttpStatusCode statusCode)
{
    var handler = new StubHttpMessageHandler(_ => new HttpResponseMessage(statusCode));

    var exception = await Assert.ThrowsAsync<HttpRequestException>(
        () => CreateClient(handler).GetAsync(1));

    Assert.Equal(statusCode, exception.StatusCode);
}
```

`[Fact]` 是沒有參數的測試，`[Theory]` 則可以用不同的資料重複執行同一個測試。

### 逾時

不需要真的等很久，讓 handler 一直不回應，再把 `Timeout` 設成很短的時間：

```csharp
[Fact]
public async Task GetAsync_逾時_拋出TaskCanceledException()
{
    var handler = new StubHttpMessageHandler(async (_, cancellationToken) =>
    {
        await Task.Delay(Timeout.Infinite, cancellationToken);
        return new HttpResponseMessage();
    });
    var httpClient = new HttpClient(handler)
    {
        BaseAddress = new Uri("https://api.example.com/v1/"),
        Timeout = TimeSpan.FromMilliseconds(50)
    };

    var exception = await Assert.ThrowsAsync<TaskCanceledException>(
        () => new AccountClient(httpClient).GetAsync(1));

    Assert.IsType<TimeoutException>(exception.InnerException);
}
```

逾時拋出的是 `TaskCanceledException`，不是 `HttpRequestException`，只攔截後者的程式會漏掉逾時。使用者自己取消請求也會拋出 `TaskCanceledException`，從 .NET 5 開始可以用 `InnerException` 是不是 `TimeoutException` 來區分。

### 重試

重試是在註冊時設定的，直接 `new AccountClient(...)` 測不到，所以這個測試要透過 DI 建立，只把最底層的 handler 換掉。需要安裝 `Microsoft.Extensions.Http.Resilience`：

```csharp
[Fact]
public async Task GetAsync_第一次失敗_會自動重試()
{
    var attempts = 0;
    var handler = new StubHttpMessageHandler(_ => ++attempts == 1
        ? new HttpResponseMessage(HttpStatusCode.ServiceUnavailable)
        : Json("""{"name":"bill","age":18}"""));

    var services = new ServiceCollection();
    services.AddHttpClient<AccountClient>(client => client.BaseAddress = new Uri("https://api.example.com/v1/"))
        .ConfigurePrimaryHttpMessageHandler(() => handler)
        .AddStandardResilienceHandler(options => options.Retry.Delay = TimeSpan.FromMilliseconds(1));
    await using var provider = services.BuildServiceProvider();

    var account = await provider.GetRequiredService<AccountClient>().GetAsync(1);

    Assert.Equal("bill", account?.Name);
    Assert.Equal(2, handler.Requests.Count);
}
```

預設的重試會從 2 秒開始等待，測試時要改短。另外 `AddStandardResilienceHandler` 預設連 POST 也會重試，如果對方的 API 重複呼叫會重複建立資料，記得用 `options.Retry.DisableForUnsafeHttpMethods()` 關掉。

## 用 Moq 也可以

原本的文章是用 Moq。因為 `SendAsync` 是 `protected`，不能直接設定，要透過 `Protected()` 並用字串指定方法名稱：

```csharp
var handler = new Mock<HttpMessageHandler>();
handler.Protected()
    .Setup<Task<HttpResponseMessage>>(
        "SendAsync", ItExpr.IsAny<HttpRequestMessage>(), ItExpr.IsAny<CancellationToken>())
    .ReturnsAsync(() => Json("""{"name":"bill","age":18}"""));

var account = await CreateClient(handler.Object).GetAsync(1);
```

| |自己寫 handler|Moq|
|-|-|-|
|額外套件|不需要|需要|
|方法名稱打錯|編譯時就會發現|執行測試才會發現|
|逾時、第一次失敗第二次成功|直接寫 C#|也做得到，但設定比較繞|
|適合|多個測試共用|專案已經在用 Moq，只需要簡單的回傳值|

現在我會建議自己寫，十幾行就能重複使用，也比較好讀。

## 容易踩到的坑

### 假資料不是合法的 JSON

我 2022 年的範例用了 `{'account':'bill','age':18}` 當假資料。JSON 的字串必須用雙引號，當時的程式只是把內容當成字串原樣回傳，所以測試會通過；一旦改用 `ReadFromJsonAsync` 解析，就會拋出 `JsonException`。假資料最好直接從對方的文件或實際回應複製。

### 重複使用同一個 HttpResponseMessage

```csharp
// 第二次請求會拋出 ObjectDisposedException
var response = Json("""{"name":"bill","age":18}""");
var handler = new StubHttpMessageHandler(_ => response);
```

程式用 `using` 釋放回應後，第二次拿到的是已經釋放的物件。每次請求都要建立新的回應，Moq 則是寫成 `ReturnsAsync(() => ...)`，而不是 `ReturnsAsync(response)`。

### BaseAddress 結尾少了斜線

`BaseAddress` 設成 `https://api.example.com/v1`，再呼叫 `accounts/1`，實際的網址會變成 `https://api.example.com/accounts/1`，`v1` 不見了。結尾要加上 `/`，而相對路徑的開頭不要加。前面檢查請求網址，就可以抓到這種錯誤。

### 欄位改名不會報錯

對方把 `name` 改成 `userName` 時，`System.Text.Json` 預設不會拋出例外，`Name` 會直接變成 `null`，即使它宣告為不可為 null 的 `string`。重要的欄位要自己檢查。

## 單元測試測不到的事

假的 handler 只能證明「對方照我想的方式回應時，我的程式是對的」，不能證明對方真的會這樣回應。金鑰過期、憑證錯誤、對方改了格式，單元測試都不會發現，這些要靠少量連到測試環境的整合測試，以及上線後的監控。

## 如果面試再被問一次

1. 單元測試不會真的呼叫外部 API，而是替換 `HttpClient` 底下的 `HttpMessageHandler`。
2. 除了成功，也要測試錯誤狀態碼、逾時與格式錯誤，並檢查送出去的請求是否正確。
3. 正式環境用 `IHttpClientFactory` 管理連線，不要自己來。
4. 對方的 API 有沒有變，要靠整合測試與監控。

## 參考

- [HttpClient 使用指引](https://learn.microsoft.com/zh-tw/dotnet/fundamentals/networking/http/httpclient-guidelines)
- [IHttpClientFactory](https://learn.microsoft.com/zh-tw/dotnet/core/extensions/httpclient-factory)
- [IHttpClientFactory 常見問題](https://learn.microsoft.com/zh-tw/dotnet/core/extensions/httpclient-factory-troubleshooting)
- [建置具復原能力的 HTTP 應用程式](https://learn.microsoft.com/zh-tw/dotnet/core/resilience/http-resilience)
- [單元測試最佳做法](https://learn.microsoft.com/zh-tw/dotnet/core/testing/unit-testing-best-practices)
- [2022 年原始範例檔](https://github.com/CI-YU/2022-ITHelp/tree/main/HttpclientExample)
