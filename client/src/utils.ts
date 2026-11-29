export const formatDate = (dateValue: string): string => {
  const isoMatch = dateValue.match(/^(\d{4})-(\d{2})-(\d{2})/)

  if (!isoMatch) {
    return dateValue
  }

  const [, year, month, day] = isoMatch
  return `${day}/${month}/${year}`
}

export const formatOrdinalDate = (dateValue: string, monthFormat: 'long' | 'short' = 'long'): string => {
  const date = new Date(`${dateValue.slice(0, 10)}T00:00:00Z`)
  if (Number.isNaN(date.getTime())) return dateValue

  const day = date.getUTCDate()
  const suffix = day % 100 >= 11 && day % 100 <= 13
    ? 'th'
    : (['th', 'st', 'nd', 'rd'][day % 10] ?? 'th')
  const month = date.toLocaleString('en-GB', { month: monthFormat, timeZone: 'UTC' })
  return `${day}${suffix} ${month} ${date.getUTCFullYear()}`
}

export const parseOptionalNumber = (value: string): number => {
  if (!value.trim()) {
    return 0
  }

  const parsed = Number.parseInt(value, 10)
  return Number.isNaN(parsed) ? 0 : parsed
}

