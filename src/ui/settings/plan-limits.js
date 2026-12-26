/**
 * Settings → Plan limits: the two percents at which builds, reviews and walk tests wait, and how many
 * repos are built at once (lane.md).
 * The windows are named by the footer's short words for them (usage.md).
 */
import { fetchPlanLimits, savePlanLimits } from '../../api.js'

export const html = `
        <section class="group" id="g-plan-limits">
          <h3>Plan limits</h3>
          <p class="lede">Automatic builds, their reviews and walk tests wait at these. Chats and routines never do. Each repo is built one issue at a time, with one review beside it.</p>
          <form class="plan-form">
            <div class="row"><label class="sub"><span>Session (5 hours), %</span><input class="input" name="fiveHour" size="4" inputmode="numeric" /></label><label class="sub"><span>Week, %</span><input class="input" name="weekly" size="4" inputmode="numeric" /></label><label class="sub"><span>Repos built at once</span><input class="input" name="maxRuns" size="4" inputmode="numeric" /></label></div>
            <div class="row"><button class="btn primary" type="submit">Save</button></div>
            <div class="state plan-state" data-state="off"></div>
          </form>
        </section>`

/** A limit as typed, or null. Checked here so a typo is said, not saved as the default, which may be looser. */
export function typedLimit(text) {
  const n = Number(String(text).replace(/[\s%]/g, ''))
  return Number.isInteger(n) && n >= 1 && n <= 100 ? n : null
}

/** How many at once, as typed, or null. */
export function typedRuns(text) {
  const n = Number(String(text).trim())
  return Number.isInteger(n) && n >= 1 ? n : null
}

export const methods = {
  setPlanLimits(limits) {
    const f = (n) => this.$('.plan-form').elements[n]
    f('fiveHour').value = String(limits.fiveHour)
    f('weekly').value = String(limits.weekly)
    f('maxRuns').value = String(limits.maxRuns)
  },

  _wirePlanLimits() {
    const form = this.$('.plan-form')
    const state = form.querySelector('.plan-state')
    const say = (text, kind = 'off') => {
      state.dataset.state = kind
      state.textContent = text
    }
    form.addEventListener('submit', async (e) => {
      e.preventDefault()
      const fiveHour = typedLimit(form.elements.fiveHour.value)
      const weekly = typedLimit(form.elements.weekly.value)
      if (fiveHour === null || weekly === null) return say('Each limit is a whole number from 1 to 100.', 'err')
      const maxRuns = typedRuns(form.elements.maxRuns.value)
      if (maxRuns === null) return say('Repos built at once is a whole number, 1 or more.', 'err')
      try {
        const res = await savePlanLimits({ fiveHour, weekly, maxRuns })
        this.setPlanLimits(res.limits)
        this.onToast('Plan limits saved')
        say('')
      } catch (err) {
        say(err.message || 'Could not save that', 'err')
      }
    })
  },
}
