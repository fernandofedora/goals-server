import { Account, Card, Category } from '../models/index.js';

export const PAYMENT_METHODS = ['cash', 'card', 'account'];

const owned = (Model, id, userId) =>
  Model.findOne({ where: { id, UserId: userId }, attributes: ['id'] });

/**
 * How a payment is made, checked for one user. The method must be one of
 * PAYMENT_METHODS; card and account need their id. Any card or account id that
 * is sent must belong to the user, whatever the method (a cash income can
 * carry the card it pays): an id from another user would move their balance.
 *
 * Returns `{ code, message }` for the first problem, or null.
 */
export async function paymentLinkError(userId, { paymentMethod, cardId, accountId }) {
  if (!PAYMENT_METHODS.includes(paymentMethod)) {
    return { code: 'PAYMENT_METHOD_INVALID', message: 'Please select a payment method' };
  }
  if (paymentMethod === 'card' && !cardId) {
    return {
      code: 'CARD_REQUIRED',
      message: 'Credit card is required when payment method is card',
    };
  }
  if (paymentMethod === 'account' && !accountId) {
    return {
      code: 'ACCOUNT_REQUIRED',
      message: 'Bank account is required when payment method is account',
    };
  }
  if (cardId && !(await owned(Card, cardId, userId))) {
    return { code: 'CARD_NOT_FOUND', message: 'Credit card not found' };
  }
  if (accountId && !(await owned(Account, accountId, userId))) {
    return { code: 'ACCOUNT_NOT_FOUND', message: 'Bank account not found' };
  }
  return null;
}

/** A category id that is sent must be one of the user's own. */
export async function categoryError(userId, categoryId) {
  if (!categoryId) return null;
  return (await owned(Category, categoryId, userId))
    ? null
    : { code: 'CATEGORY_NOT_FOUND', message: 'Category not found' };
}
