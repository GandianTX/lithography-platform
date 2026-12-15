import type { PersistenceTransactionContext } from '@app-types/common/transaction.types';
import type { TransactionRunner } from '@src/usecases/common/ports/transaction-runner.contract';
import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, type EntityManager } from 'typeorm';
import { createTypeOrmPersistenceTransactionContext } from './typeorm-persistence-transaction-context';

@Injectable()
export class TypeOrmTransactionRunner implements TransactionRunner {
  constructor(
    @InjectDataSource()
    private readonly dataSource: DataSource,
  ) {}

  async run<T>(
    callback: (transactionContext: PersistenceTransactionContext) => Promise<T>,
    options?: { consistentRead?: boolean },
  ): Promise<T> {
    const execute = (manager: EntityManager) =>
      callback(createTypeOrmPersistenceTransactionContext(manager));
    return options?.consistentRead
      ? this.dataSource.manager.transaction('REPEATABLE READ', execute)
      : this.dataSource.manager.transaction(execute);
  }
}
