export const adjustBankForSalaryChange = (
  bankedMinutes: number,
  previousHourlyWage: number,
  newHourlyWage: number,
) => {
  if (
    !Number.isFinite(bankedMinutes) ||
    bankedMinutes < 0 ||
    !Number.isFinite(previousHourlyWage) ||
    previousHourlyWage <= 0 ||
    !Number.isFinite(newHourlyWage) ||
    newHourlyWage <= 0
  ) {
    throw new Error("Invalid salary bank adjustment values");
  }

  return Math.round(bankedMinutes * (previousHourlyWage / newHourlyWage));
};
