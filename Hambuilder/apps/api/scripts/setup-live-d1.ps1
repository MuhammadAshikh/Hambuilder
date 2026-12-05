param(
	[Parameter(Mandatory = $false)]
	[ValidatePattern("^[0-9a-fA-F]{32}$")]
	[string] $AccountId
)

$ErrorActionPreference = "Stop"

$workspace = (Resolve-Path (Join-Path $PSScriptRoot "..\\..\\..")).Path
$config = Join-Path $PSScriptRoot "..\\wrangler.jsonc"
$config = [System.IO.Path]::GetFullPath($config)
$databaseName = "hambuilder-prod"

Write-Host "This will create or reuse the live Cloudflare D1 database '$databaseName' and apply migrations."
if ([string]::IsNullOrWhiteSpace($AccountId)) {
	$AccountId = Read-Host "Paste the Cloudflare account ID (visible on the dashboard overview)"
}
if ($AccountId -notmatch '^[0-9a-fA-F]{32}$') {
	throw "A valid 32-character Cloudflare account ID is required."
}
$env:CLOUDFLARE_ACCOUNT_ID = $AccountId.Trim()

Push-Location $workspace
try {
	$nodeDir = $env:NVM_SYMLINK
	if ($nodeDir -and (Test-Path (Join-Path $nodeDir "npx.cmd"))) {
		$env:PATH = "$nodeDir;$env:PATH"
		$npx = Join-Path $nodeDir "npx.cmd"
	}
	else {
		$npx = "npx.cmd"
	}

	& $npx wrangler whoami
	if ($LASTEXITCODE -ne 0) {
		Write-Host "Starting Cloudflare browser authorization..."
		& $npx wrangler login
		if ($LASTEXITCODE -ne 0) {
			throw "Cloudflare browser authorization did not complete."
		}
		& $npx wrangler whoami
		if ($LASTEXITCODE -ne 0) {
			throw "Cloudflare authentication completed, but the Wrangler session could not be verified."
		}
	}

	$listOutput = & $npx wrangler d1 list --json --config $config
	if ($LASTEXITCODE -ne 0) {
		throw "Could not list live D1 databases."
	}

	$databases = @($listOutput | ConvertFrom-Json)
	$database = $databases | Where-Object { $_.name -eq $databaseName } | Select-Object -First 1

	if (-not $database) {
		& $npx wrangler d1 create $databaseName --config $config
		if ($LASTEXITCODE -ne 0) {
			throw "Could not create the live D1 database."
		}

		$listOutput = & $npx wrangler d1 list --json --config $config
		if ($LASTEXITCODE -ne 0) {
			throw "Could not verify the created D1 database."
		}
		$databases = @($listOutput | ConvertFrom-Json)
		$database = $databases | Where-Object { $_.name -eq $databaseName } | Select-Object -First 1
	}

	if (-not $database -or -not $database.uuid) {
		throw "The live D1 database was not found after provisioning."
	}

	$configJson = Get-Content -Raw -LiteralPath $config | ConvertFrom-Json
	$databaseId = @($database.uuid)[0]
	if ($databaseId -notmatch '^[0-9a-fA-F-]{36}$') {
		throw "Cloudflare returned an invalid D1 database UUID."
	}
	$configJson.d1_databases = @(
		@{
			binding = "DB"
			database_name = $databaseName
			database_id = [string] $databaseId
			migrations_dir = "migrations"
		}
	)
	$configJson | ConvertTo-Json -Depth 20 | Set-Content -LiteralPath $config -Encoding utf8

	& $npx wrangler d1 migrations apply DB --remote --force --config $config
	if ($LASTEXITCODE -ne 0) {
		throw "Could not apply migrations to the live D1 database."
	}

	Write-Host "Live D1 database '$databaseName' is configured and migrations are applied."
}
finally {
	Remove-Item Env:CLOUDFLARE_API_TOKEN -ErrorAction SilentlyContinue
	Remove-Item Env:CLOUDFLARE_ACCOUNT_ID -ErrorAction SilentlyContinue
	Pop-Location
}
