use super::{Failure, PUBLIC_KEY};
use reqwest::{redirect::Policy, ClientBuilder, StatusCode, Url};
use semver::Version;
use serde::Deserialize;
use std::{collections::HashMap, time::Duration};
use tauri::AppHandle;
use tauri_plugin_updater::{Update, UpdaterExt};

const REPO: &str = "https://api.github.com/repos/MaoLikeQvQ/Agent-Devdesk";
#[cfg(not(feature = "update-fixture"))]
const RELEASES: &str = "https://github.com/MaoLikeQvQ/Agent-Devdesk/releases";
#[cfg(feature = "update-fixture")]
const RELEASES: &str = env!("DEVDESK_FIXTURE_RELEASES");
const TIMEOUT: Duration = Duration::from_secs(25);
const MAX_MANIFEST: usize = 65536;

#[derive(Deserialize)]
struct Manifest { version: String, #[serde(default)] notes: String, platforms: HashMap<String, Asset> }
#[derive(Deserialize)]
struct Asset { url: String, signature: String }
#[derive(Clone, Debug, PartialEq)]
pub struct Release {
    pub version: String,
    pub notes: String,
    pub signature: String,
    pub url: String,
}

impl Release {
    pub fn newer_than(&self, current: &str) -> bool {
        matches!((Version::parse(&self.version), Version::parse(current)), (Ok(v), Ok(c)) if v.pre.is_empty() && v.build.is_empty() && v > c)
    }
}

fn trusted(url: &Url) -> bool {
    #[cfg(feature = "update-fixture")]
    if url.scheme() == "http" && url.host_str() == Some("127.0.0.1") {
        return url.as_str().starts_with(&format!("{RELEASES}/"));
    }
    url.scheme() == "https" && url.port().is_none() && url.username().is_empty() && url.password().is_none()
        && matches!(url.host_str(), Some("github.com" | "api.github.com" | "release-assets.githubusercontent.com" | "objects.githubusercontent.com" | "github-releases.githubusercontent.com"))
}

fn restrict(builder: ClientBuilder) -> ClientBuilder {
    builder.connect_timeout(Duration::from_secs(10)).redirect(Policy::custom(|attempt| {
        if attempt.previous().len() <= 5 && trusted(attempt.url()) { attempt.follow() } else { attempt.stop() }
    }))
}

fn parse(bytes: &[u8], current: &str) -> Result<Option<Release>, Failure> {
    let mut data: Manifest = serde_json::from_slice(bytes).map_err(|_| "manifest")?;
    let asset = data.platforms.remove("darwin-aarch64").ok_or("manifest")?;
    let version = Version::parse(&data.version).map_err(|_| "manifest")?;
    let url = format!("{RELEASES}/download/v{version}/Agent-Devdesk_{version}_aarch64.app.tar.gz");
    if !version.pre.is_empty() || !version.build.is_empty() || asset.url != url || asset.signature.trim().is_empty()
        || asset.signature.len() > 8192 || data.notes.len() > 32768 { return Err("manifest".into()); }
    if version <= Version::parse(current).map_err(|_| "unsupported")? { return Ok(None); }
    Ok(Some(Release { version: data.version, notes: data.notes, signature: asset.signature, url }))
}

fn status(code: u16, retry: Option<String>) -> Result<(), Failure> {
    match code {
        200 | 404 => Ok(()),
        403 | 429 => Err(Failure { code: "limited", retry }),
        500..=599 => Err("network".into()),
        _ => Err("manifest".into()),
    }
}

async fn fetch(client: &reqwest::Client, url: &str) -> Result<Option<Vec<u8>>, Failure> {
    let url = Url::parse(url).map_err(|_| "manifest")?;
    if !trusted(&url) { return Err("manifest".into()); }
    let mut response = client.get(url).send().await.map_err(|_| "network")?;
    let headers = response.headers();
    let retry = headers.get("retry-after").or_else(|| headers.get("x-ratelimit-reset"))
        .and_then(|v| v.to_str().ok()).filter(|s| s.len() <= 64).map(str::to_owned);
    status(response.status().as_u16(), retry)?;
    if response.status() == StatusCode::NOT_FOUND { return Ok(None); }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| "network")? {
        if bytes.len() + chunk.len() > MAX_MANIFEST { return Err("manifest".into()); }
        bytes.extend_from_slice(&chunk);
    }
    Ok(Some(bytes))
}

fn no_release(latest: bool, repo: &[u8]) -> Result<(), Failure> {
    if latest { return Err("manifest".into()); }
    let data: serde_json::Value = serde_json::from_slice(repo).map_err(|_| "network")?;
    if data["private"] != false || data["full_name"] != "MaoLikeQvQ/Agent-Devdesk" { return Err("network".into()); }
    Ok(())
}

pub enum Discovery { Unpublished, Current, New(Release) }

pub async fn discover(current: &str) -> Result<Discovery, Failure> {
    if !cfg!(all(target_os = "macos", target_arch = "aarch64")) { return Err("unsupported".into()); }
    let client = restrict(reqwest::Client::builder()).timeout(TIMEOUT).user_agent("Agent-Devdesk/Updater")
        .build().map_err(|_| "network")?;
    let manifest = fetch(&client, &format!("{RELEASES}/latest/download/latest.json")).await?;
    if let Some(raw) = manifest {
        return Ok(parse(&raw, current)?.map_or(Discovery::Current, Discovery::New));
    }
    if fetch(&client, &format!("{REPO}/releases/latest")).await?.is_some() { return Err("manifest".into()); }
    no_release(false, &fetch(&client, REPO).await?.ok_or("network")?)?;
    Ok(Discovery::Unpublished)
}

// The plugin may collapse HTTP errors into NoReleaseFound. Classify above first;
// only let its downloader operate on the exact same pinned candidate.
pub async fn bind(app: &AppHandle, release: &Release) -> Result<Update, Failure> {
    if PUBLIC_KEY.is_empty() { return Err("key".into()); }
    let url = Url::parse(&format!("{RELEASES}/latest/download/latest.json")).map_err(|_| "manifest")?;
    let updater = app.updater_builder().endpoints(vec![url]).map_err(|_| "manifest")?
        .configure_client(restrict).timeout(Duration::from_secs(900)).build().map_err(|_| "manifest")?;
    let update = tokio::time::timeout(TIMEOUT, updater.check()).await.map_err(|_| "network")?
        .map_err(|_| "network")?.ok_or("manifest")?;
    if update.version != release.version || update.download_url.as_str() != release.url || update.signature != release.signature {
        return Err("manifest".into());
    }
    Ok(update)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn distinguish_missing_asset_from_public_empty_repo() {
        assert!(no_release(false, br#"{"private":false,"full_name":"MaoLikeQvQ/Agent-Devdesk"}"#).is_ok());
        assert_eq!(no_release(true, b"").unwrap_err().code, "manifest");
        assert_eq!(no_release(false, b"{}").unwrap_err().code, "network");
        for code in [403, 429] { assert_eq!(status(code, Some("20".into())).unwrap_err().retry.unwrap(), "20"); }
        assert_eq!(status(503, None).unwrap_err().code, "network");
        for url in ["http://github.com", "https://github.com.evil.org", "https://github.com@localhost", "https://github.com:444"] {
            assert!(!trusted(&Url::parse(url).unwrap()));
        }
    }
    #[test]
    fn reject_wrong_tag_platform_and_unstable_versions() {
        let fixture = |v: &str, platform: &str, tag: &str| serde_json::to_vec(&serde_json::json!({"version":v,"platforms":{(platform):{
            "url":format!("{RELEASES}/download/v{tag}/Agent-Devdesk_{v}_aarch64.app.tar.gz"),"signature":"signed"}}})).unwrap();
        let platform = "darwin-aarch64";
        let valid = fixture("1.0.0", platform, "1.0.0");
        assert!(parse(&valid,"0.9.0").unwrap().is_some());
        for v in ["1.0.0", "2.0.0"] { assert!(parse(&valid,v).unwrap().is_none()); }
        for bytes in [fixture("1.0.0", "windows", "1.0.0"), fixture("1.0.0",platform,"2.0.0"), fixture("1.0.0-rc",platform,"1.0.0-rc")] {
            assert!(parse(&bytes,"0.1.0").is_err());
        }
    }
}
