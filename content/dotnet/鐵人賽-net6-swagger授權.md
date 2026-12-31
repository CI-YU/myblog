---
title: "在 Swagger UI 測試需要 JWT 的 API：.NET 10 內建 OpenAPI 的設定方式"
date: 2022-09-27T00:51:18+08:00
lastmod: 2026-12-31T10:00:00+08:00
draft: false
summary: "用 .NET 10 內建的 OpenAPI 搭配 Swagger UI 測試需要 JWT 的 API，讓鎖頭只出現在需要登入的 API，並說明正式環境該隱藏還是只開放內部網路。"
tags: ["2022鐵人賽", "Swagger", "OpenAPI", "JWT"]
---

> 這篇原本是 2022 年鐵人賽的文章，2026 年 12 月整合當時的 Swagger 共兩篇重新改寫，範例在 .NET 10、Microsoft.AspNetCore.OpenApi 10.0 與 Swashbuckle.AspNetCore.SwaggerUI 11.0 上執行過。

API 加上 `[Authorize]` 之後，直接在 Swagger UI 按執行只會得到 401。要能測試，得讓 Swagger UI 知道這個網站使用 JWT，並在請求裡帶上 token。

2022 年的做法是靠 Swashbuckle 的 `AddSwaggerGen`。現在 ASP.NET Core 有內建的 OpenAPI 套件，做法不太一樣，舊的程式碼直接搬過來也無法編譯。

## 套件的分工變了

.NET 9 開始，Web API 範本改用微軟自己的 `Microsoft.AspNetCore.OpenApi`，不再附上 Swashbuckle。不過它只負責產生文件，沒有畫面：

| 工作 | 2022 年 | 現在 |
|---|---|---|
| 產生 OpenAPI 文件 | `Swashbuckle.AspNetCore` | `Microsoft.AspNetCore.OpenApi` |
| 測試畫面 | `Swashbuckle.AspNetCore` | `Swashbuckle.AspNetCore.SwaggerUI` |
| 修改文件內容 | `IOperationFilter` | `IOpenApiOperationTransformer` |
| 文件網址 | `/swagger/v1/swagger.json` | `/openapi/v1.json` |

我還是習慣用 Swagger UI，所以只另外安裝畫面的套件：

```bash
dotnet add package Swashbuckle.AspNetCore.SwaggerUI
dotnet add package Microsoft.AspNetCore.Authentication.JwtBearer
```

既有專案用 Swashbuckle 跑得好好的，不需要特地換掉。新專案再直接用內建的就好。

## 自己簽發 JWT

帳號都在自己的系統裡，只給自家前端使用時，自己簽發 token 就夠了。需要單一登入，或是要讓第三方登入時，再考慮 Keycloak、Entra ID 這類服務。

```csharp
public class JwtOptions
{
    public string Issuer { get; set; } = "";
    public string Audience { get; set; } = "";
    public string SignKey { get; set; } = "";
}

public class TokenService(JwtOptions jwt)
{
    public string Create(string account, params string[] roles)
    {
        var key = new SymmetricSecurityKey(Encoding.UTF8.GetBytes(jwt.SignKey));

        return new JsonWebTokenHandler().CreateToken(new SecurityTokenDescriptor
        {
            Issuer = jwt.Issuer,
            Audience = jwt.Audience,
            Expires = DateTime.UtcNow.AddMinutes(30),
            Subject = new ClaimsIdentity(
            [
                new Claim("sub", account),
                .. roles.Select(role => new Claim("roles", role))
            ]),
            SigningCredentials = new SigningCredentials(key, SecurityAlgorithms.HmacSha256)
        });
    }
}
```

2022 年多裝了一個 `JWT` 套件來產生 token，現在不用了，`JsonWebTokenHandler` 會跟著 JwtBearer 一起安裝。

`Issuer` 和 `Audience` 可以放在 `appsettings.json`，`SignKey` 不行。拿到它的人可以簽出任何身分的 token，所以不要提交到 Git，開發時用 User Secrets，正式環境用環境變數：

```bash
dotnet user-secrets init
dotnet user-secrets set "Jwt:SignKey" "$(openssl rand -base64 48)"
```

金鑰也不能太短。我用 8 個字元測試，網站可以正常啟動，直到呼叫登入才出現 500 錯誤 `IDX10653`。HS256 建議至少使用 32 bytes 的隨機值。

## 驗證 token

```csharp
var jwt = builder.Configuration.GetSection("Jwt").Get<JwtOptions>()
    ?? throw new InvalidOperationException("缺少 Jwt 設定");

builder.Services.AddSingleton(jwt);
builder.Services.AddSingleton<TokenService>();

builder.Services
    .AddAuthentication(JwtBearerDefaults.AuthenticationScheme)
    .AddJwtBearer(options =>
    {
        options.MapInboundClaims = false;
        options.TokenValidationParameters = new TokenValidationParameters
        {
            ValidIssuer = jwt.Issuer,
            ValidAudience = jwt.Audience,
            IssuerSigningKey = new SymmetricSecurityKey(Encoding.UTF8.GetBytes(jwt.SignKey)),
            ValidAlgorithms = [SecurityAlgorithms.HmacSha256],
            NameClaimType = "sub",
            RoleClaimType = "roles"
        };
    });
```

- **MapInboundClaims**：預設會把 `sub` 這類短名稱換成一長串網址格式的名稱。關掉之後，token 裡寫什麼，程式就讀到什麼。
- **NameClaimType、RoleClaimType**：告訴 ASP.NET Core 哪個欄位是帳號、哪個是角色，`User.Identity.Name` 和 `[Authorize(Roles = "admin")]` 才會正常運作。

另外，過期時間預設有 5 分鐘的寬限(`ClockSkew`)。測試時發現 token 過期了還能用，通常就是這個原因。

## 讓 Swagger UI 出現 Authorize 按鈕

先在文件裡宣告「這個網站使用 Bearer token」：

```csharp
public class BearerSecuritySchemeTransformer : IOpenApiDocumentTransformer
{
    public Task TransformAsync(OpenApiDocument document, OpenApiDocumentTransformerContext context, CancellationToken cancellationToken)
    {
        document.AddComponent<IOpenApiSecurityScheme>("Bearer", new OpenApiSecurityScheme
        {
            Type = SecuritySchemeType.Http,
            Scheme = "bearer",
            BearerFormat = "JWT",
            Description = "貼上登入 API 回傳的 token，不用加 Bearer"
        });

        return Task.CompletedTask;
    }
}
```

`Type` 使用 `Http`，Swagger UI 會自動補上 `Bearer`，只要貼 token。自己又多打一次，送出的就會變成 `Bearer Bearer ...`，結果是 401。

## 不需要登入的 API 不要顯示鎖頭

如果把安全性需求套用到整份文件，連登入 API 都會有鎖頭，看文件的人無法分辨哪些真的需要登入。所以改成逐支判斷，有 `[Authorize]` 而且沒有 `[AllowAnonymous]` 才加上去：

```csharp
public class AuthorizeOperationTransformer : IOpenApiOperationTransformer
{
    public Task TransformAsync(OpenApiOperation operation, OpenApiOperationTransformerContext context, CancellationToken cancellationToken)
    {
        var metadata = context.Description.ActionDescriptor.EndpointMetadata;

        if (!metadata.OfType<IAuthorizeData>().Any() || metadata.OfType<IAllowAnonymous>().Any())
        {
            return Task.CompletedTask;
        }

        operation.Security =
        [
            new OpenApiSecurityRequirement
            {
                [new OpenApiSecuritySchemeReference("Bearer", context.Document)] = []
            }
        ];

        return Task.CompletedTask;
    }
}
```

網路上很多範例(包含我 2022 年寫的)會用 `new OpenApiSecurityScheme { Reference = new OpenApiReference { ... } }`。.NET 10 使用的 `Microsoft.OpenApi` 2.x 已經沒有這種寫法，會直接編譯失敗，要改成上面的 `OpenApiSecuritySchemeReference`。

接著在 `Program.cs` 註冊：

```csharp
builder.Services.AddOpenApi(options =>
{
    options.AddDocumentTransformer<BearerSecuritySchemeTransformer>();
    options.AddOperationTransformer<AuthorizeOperationTransformer>();
});

var app = builder.Build();

if (app.Configuration.GetValue<bool>("Swagger:Enabled"))
{
    app.MapOpenApi();
    app.UseSwaggerUI(options =>
    {
        options.SwaggerEndpoint("/openapi/v1.json", "v1");
        options.EnablePersistAuthorization();
    });
}

app.UseAuthentication();
app.UseAuthorization();
```

打開 `/swagger`，只有需要登入的三支 API 有鎖頭：

![Swagger UI 畫面，version 與 login 沒有鎖頭，me、admin、root 有鎖頭](/assets/swagger-jwt/lock-icons.jpg)

`EnablePersistAuthorization` 會記住 token，重新整理後不用再貼一次。它是存在瀏覽器的 localStorage，建議只在開發環境使用。

畫面上的中文說明來自程式的 `<summary>` 註解。.NET 10 不用再寫 `IncludeXmlComments`，在專案檔打開文件輸出就會自動讀取：

```xml
<GenerateDocumentationFile>true</GenerateDocumentationFile>
<NoWarn>$(NoWarn);1591</NoWarn>
```

## 測試結果

先呼叫登入 API 取得 token，按右上角的 Authorize 貼上，再執行其他 API。登入的帳號只有 `admin` 角色：

| API | 屬性 | 沒有 token | 有 token |
|---|---|---|---|
| version | 無 | 200 | 200 |
| login | `[AllowAnonymous]` | 200 | 200 |
| me | `[Authorize]` | 401 | 200 |
| admin | `[Authorize(Roles = "admin")]` | 401 | 200 |
| root | `[Authorize(Roles = "root")]` | 401 | 403 |

401 是不知道你是誰，403 是知道你是誰但權限不夠。貼了 token 還是 401，先檢查 token 本身；變成 403，就要看角色。

### 全站預設要登入的情況

有些專案會用 `FallbackPolicy`，讓沒加屬性的 API 也必須登入。這時有兩個地方要跟著改：

1. `/openapi/v1.json` 也會變成 401，Swagger UI 打得開但讀不到文件。要改成 `app.MapOpenApi().AllowAnonymous()`。
2. 沒加屬性的 API 實際上需要登入，畫面卻沒有鎖頭。判斷式要改成只排除 `[AllowAnonymous]`。

## 正式環境要不要開放

我的做法有兩種，看正式環境有沒有測試的需求：

**直接隱藏**。上面用 `Swagger:Enabled` 控制，`appsettings.json` 設為 `false`，只在 `appsettings.Development.json` 設為 `true`。沒有開啟時，畫面和文件都是 404。

**只允許內部網路**。正式環境偶爾需要用 Swagger 確認問題時，就開啟它，再由防火牆限制這些路徑只能從內部網路連線。這需要能依照網址路徑判斷的防火牆或反向代理，只能設定 IP 和 Port 的防火牆做不到。

用第二種做法時，要擋的路徑有兩個：

- `/swagger`：測試畫面
- `/openapi`：文件本身

只擋 `/swagger` 的話，外面的人還是可以直接下載 `/openapi/v1.json`，所有 API 的路徑和參數都在裡面。從 Swashbuckle 換到內建套件時特別容易漏掉，因為以前兩者都在 `/swagger` 底下，擋一個就夠了。

不管選哪一種，隱藏 Swagger 都**不等於保護 API**。別人不需要文件也能呼叫，該加的 `[Authorize]` 還是要加。

## 總結

1. 新專案用內建的 `Microsoft.AspNetCore.OpenApi` 產生文件，畫面另外安裝 Swagger UI。
2. 用 transformer 逐支判斷，鎖頭只出現在需要登入的 API。
3. 簽章金鑰要夠長，而且不要提交到 Git。
4. 正式環境隱藏，或是限制內部網路，並記得 `/swagger` 和 `/openapi` 都要擋。

## 參考

- [ASP.NET Core 的 OpenAPI 支援](https://learn.microsoft.com/aspnet/core/fundamentals/openapi/aspnetcore-openapi)
- [自訂 OpenAPI 文件](https://learn.microsoft.com/aspnet/core/fundamentals/openapi/customize-openapi)
- [搭配 Swagger UI 使用](https://learn.microsoft.com/aspnet/core/fundamentals/openapi/using-openapi-documents)
- [設定 JWT Bearer 驗證](https://learn.microsoft.com/aspnet/core/security/authentication/configure-jwt-bearer-authentication)
- 2022 年原始範例檔：[Swagger](https://github.com/CI-YU/2022-ITHelp/tree/main/SwaggerExample)、[Swagger 授權](https://github.com/CI-YU/2022-ITHelp/tree/main/SwaggerExample_Advanced_Authorization)
