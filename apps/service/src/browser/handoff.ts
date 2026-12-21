import type { Page } from 'playwright'

// 在页面内只判断可见的拦截特征，不传回题面、输入值或验证令牌。
export async function needsHuman(page: Page) {
  if (page.isClosed() || !/^https?:/.test(page.url())) return false
  return page.locator('html').evaluate(root => {
    const widgets = [
      'iframe[src*="challenges.cloudflare.com/"]', 'iframe[src*="recaptcha/" i]',
      'iframe[src*="hcaptcha.com/" i]', 'iframe[title*="captcha" i]',
      'input[name*="captcha" i]', 'input[id*="captcha" i]', 'img[src*="captcha" i]',
      '#challenge-running', '#challenge-stage', '.geetest_panel', '.geetest_slider',
    ]
    const heading = /^(?:请(?:完成|进行|通过)?\s*)?(?:人机(?:身份)?验证|验证您是(?:真人|人类)|安全验证|滑动验证|verify (?:that )?you(?: are|'re) (?:a )?human|are you (?:a )?robot|security verification|captcha)(?:[.?!。！？…\s]|$)/i
    const titles = 'h1,h2,[role=heading],[role=dialog]'
    for (const element of root.querySelectorAll([...widgets, titles].join(','))) {
      const rect = element.getBoundingClientRect()
      if (rect.width <= 1 || rect.height <= 1 ||
          !element.checkVisibility({ checkVisibilityCSS: true, checkOpacity: true })) continue
      if (element.matches(titles)) {
        if (element instanceof HTMLElement && heading.test(element.innerText.trim())) return true
        continue
      }
      if (element.closest('.grecaptcha-badge,[data-size="invisible"]') ||
          element.getAttribute('src')?.includes('size=invisible')) continue
      return true
    }
    return heading.test(document.title.trim()) ||
      (/^(just a moment|请稍候)/i.test(document.title) && !!root.querySelector('#challenge-form,[id^="cf-chl-"]'))
  }, undefined, { timeout: 2000 })
}
